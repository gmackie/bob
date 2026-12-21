/**
 * Reads behind the provider-account pages (accounts.* RPCs): the latest state
 * of every account, usage by model / caller / hour / day, account history,
 * quota history from both meter sources, and the runs an account served.
 *
 * Every read is scoped to the caller's workspaces. Usage reads the hourly
 * ledger and the daily rollups together: a day is in exactly one of them (its
 * hourly rows are deleted in the same transaction that writes its daily row),
 * so adding both never double-counts. Hour grouping reads the hourly ledger
 * only. Time filters use typed comparisons (see budget-store.ts).
 */
import { and, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import {
  budgetAccountEvents,
  budgetAccounts,
  budgetMeterSamples,
  budgetSessionLinks,
  budgetSessionUsage,
  budgetUsageDaily,
  budgetUsageLedger,
} from "./budget-schema.js";
import { agentRuns, chatConversations, workItems } from "./schema.js";

type Db = PgDatabase<PgQueryResultHKT, any, any>;

export type AccountRange = "24h" | "7d" | "30d" | "90d";
export const ACCOUNT_RANGES: readonly AccountRange[] = ["24h", "7d", "30d", "90d"];
const RANGE_HOURS: Record<AccountRange, number> = { "24h": 24, "7d": 168, "30d": 720, "90d": 2_160 };
export type AccountUsageGroup = "model" | "caller" | "hour" | "day";

/** Histograms are summed element by element up to this many buckets (the ledger uses 10). */
const HISTOGRAM_SLOTS = 16;

export function rangeStart(range: AccountRange, now: Date): Date {
  return new Date(now.getTime() - RANGE_HOURS[range] * 3_600_000);
}

export interface AccountUsageRow {
  key: string;
  provider: string;
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  latencyMsSum: number;
  latencyHistogram: number[];
}

type UsageTable = typeof budgetUsageLedger | typeof budgetUsageDaily;

function usageColumns(table: UsageTable, key: SQL<string>) {
  const sum = (column: AnyPgColumn) => sql<string>`coalesce(sum(${column}), 0)::bigint`;
  const slots: Record<string, SQL<string>> = {};
  for (let i = 1; i <= HISTOGRAM_SLOTS; i += 1) {
    slots[`h${i}`] = sql<string>`coalesce(sum(coalesce(${table.latencyHistogram}[${sql.raw(String(i))}], 0)), 0)::bigint`;
  }
  return {
    key,
    provider: sql<string>`max(${table.provider})`,
    requests: sum(table.requests),
    failed: sum(table.failed),
    inputTokens: sum(table.inputTokens),
    outputTokens: sum(table.outputTokens),
    reasoningTokens: sum(table.reasoningTokens),
    cacheReadTokens: sum(table.cacheReadTokens),
    cacheCreationTokens: sum(table.cacheCreationTokens),
    totalTokens: sum(table.totalTokens),
    latencyMsSum: sum(table.latencyMsSum),
    ...slots,
  };
}

function toUsageRow(raw: Record<string, unknown>): AccountUsageRow {
  const histogram: number[] = [];
  for (let i = 1; i <= HISTOGRAM_SLOTS; i += 1) histogram.push(Number(raw[`h${i}`] ?? 0));
  while (histogram.length > 0 && histogram[histogram.length - 1] === 0) histogram.pop();
  return {
    key: String(raw.key),
    provider: String(raw.provider ?? ""),
    requests: Number(raw.requests),
    failed: Number(raw.failed),
    inputTokens: Number(raw.inputTokens),
    outputTokens: Number(raw.outputTokens),
    reasoningTokens: Number(raw.reasoningTokens),
    cacheReadTokens: Number(raw.cacheReadTokens),
    cacheCreationTokens: Number(raw.cacheCreationTokens),
    totalTokens: Number(raw.totalTokens),
    latencyMsSum: Number(raw.latencyMsSum),
    latencyHistogram: histogram,
  };
}

function mergeUsage(into: AccountUsageRow, add: AccountUsageRow): AccountUsageRow {
  const histogram = [...into.latencyHistogram];
  add.latencyHistogram.forEach((n, i) => {
    histogram[i] = (histogram[i] ?? 0) + n;
  });
  return {
    key: into.key,
    provider: into.provider || add.provider,
    requests: into.requests + add.requests,
    failed: into.failed + add.failed,
    inputTokens: into.inputTokens + add.inputTokens,
    outputTokens: into.outputTokens + add.outputTokens,
    reasoningTokens: into.reasoningTokens + add.reasoningTokens,
    cacheReadTokens: into.cacheReadTokens + add.cacheReadTokens,
    cacheCreationTokens: into.cacheCreationTokens + add.cacheCreationTokens,
    totalTokens: into.totalTokens + add.totalTokens,
    latencyMsSum: into.latencyMsSum + add.latencyMsSum,
    latencyHistogram: histogram,
  };
}

/** Usage grouped by model, caller (bob | server | interactive), UTC hour or UTC day. */
export async function readAccountUsage(
  db: Db,
  input: { workspaceIds: readonly string[]; since: Date; by: AccountUsageGroup; authIndex?: string; provider?: string },
): Promise<AccountUsageRow[]> {
  if (input.workspaceIds.length === 0) return [];
  const ledgerKey = {
    model: sql<string>`${budgetUsageLedger.model}`,
    caller: sql<string>`${budgetUsageLedger.source}`,
    hour: sql<string>`to_char(${budgetUsageLedger.hour} at time zone 'UTC', 'YYYY-MM-DD"T"HH24":00:00Z"')`,
    day: sql<string>`to_char(${budgetUsageLedger.hour} at time zone 'UTC', 'YYYY-MM-DD')`,
  }[input.by];
  const ledgerWhere = and(
    inArray(budgetUsageLedger.workspaceId, [...input.workspaceIds]),
    gte(budgetUsageLedger.hour, input.since),
    input.authIndex ? eq(budgetUsageLedger.authIndex, input.authIndex) : undefined,
    input.provider ? eq(budgetUsageLedger.provider, input.provider) : undefined,
  );
  const hourly = await db.select(usageColumns(budgetUsageLedger, ledgerKey)).from(budgetUsageLedger).where(ledgerWhere).groupBy(ledgerKey);

  let daily: Record<string, unknown>[] = [];
  if (input.by !== "hour") {
    const dailyKey = {
      model: sql<string>`${budgetUsageDaily.model}`,
      caller: sql<string>`${budgetUsageDaily.source}`,
      hour: sql<string>`''`,
      day: sql<string>`to_char(${budgetUsageDaily.day}, 'YYYY-MM-DD')`,
    }[input.by];
    const sinceDay = input.since.toISOString().slice(0, 10);
    daily = await db
      .select(usageColumns(budgetUsageDaily, dailyKey))
      .from(budgetUsageDaily)
      .where(
        and(
          inArray(budgetUsageDaily.workspaceId, [...input.workspaceIds]),
          gte(budgetUsageDaily.day, sinceDay),
          input.authIndex ? eq(budgetUsageDaily.authIndex, input.authIndex) : undefined,
          input.provider ? eq(budgetUsageDaily.provider, input.provider) : undefined,
        ),
      )
      .groupBy(dailyKey);
  }

  const byKey = new Map<string, AccountUsageRow>();
  for (const raw of [...hourly, ...daily] as Record<string, unknown>[]) {
    const row = toUsageRow(raw);
    const existing = byKey.get(row.key);
    byKey.set(row.key, existing ? mergeUsage(existing, row) : row);
  }
  const rows = [...byKey.values()];
  return input.by === "hour" || input.by === "day" ? rows.sort((a, b) => a.key.localeCompare(b.key)) : rows.sort((a, b) => b.totalTokens - a.totalTokens);
}

export interface AccountStateRow {
  workspaceId: string;
  accountId: string;
  hostId: string;
  authIndex: string | null;
  provider: string;
  label: string;
  status: string;
  detail: string | null;
  state: Record<string, unknown> | null;
  updatedAt: Date;
}

export interface LatestMeterRow {
  accountKey: string;
  accountId: string;
  authIndex: string | null;
  windowName: string;
  windowMinutes: number | null;
  usedPercent: number;
  resetsAt: Date | null;
  status: string | null;
  observedAt: Date;
  source: string;
}

/** Every account's latest state, and the newest reading per window from either source. */
export async function readAccountsOverview(
  db: Db,
  input: { workspaceIds: readonly string[]; now: Date; authIndex?: string },
): Promise<{ accounts: AccountStateRow[]; meters: LatestMeterRow[] }> {
  if (input.workspaceIds.length === 0) return { accounts: [], meters: [] };
  const ids = [...input.workspaceIds];
  const accountKey = sql<string>`coalesce(${budgetMeterSamples.authIndex}, ${budgetMeterSamples.accountId})`;
  const [accounts, meters] = await Promise.all([
    db
      .select()
      .from(budgetAccounts)
      .where(and(inArray(budgetAccounts.workspaceId, ids), input.authIndex ? eq(budgetAccounts.authIndex, input.authIndex) : undefined))
      .orderBy(budgetAccounts.provider, budgetAccounts.accountId),
    db
      .selectDistinctOn([accountKey, budgetMeterSamples.windowName], {
        accountKey,
        accountId: budgetMeterSamples.accountId,
        authIndex: budgetMeterSamples.authIndex,
        windowName: budgetMeterSamples.windowName,
        windowMinutes: budgetMeterSamples.windowMinutes,
        usedPercent: budgetMeterSamples.usedPercent,
        resetsAt: budgetMeterSamples.resetsAt,
        status: budgetMeterSamples.status,
        observedAt: budgetMeterSamples.observedAt,
        source: budgetMeterSamples.source,
      })
      .from(budgetMeterSamples)
      .where(
        and(
          inArray(budgetMeterSamples.workspaceId, ids),
          eq(budgetMeterSamples.model, ""),
          gte(budgetMeterSamples.observedAt, new Date(input.now.getTime() - 8 * 86_400_000)),
          input.authIndex ? eq(budgetMeterSamples.authIndex, input.authIndex) : undefined,
        ),
      )
      // Newest first per (account, window); on a tie the header reading wins.
      .orderBy(accountKey, budgetMeterSamples.windowName, desc(budgetMeterSamples.observedAt), budgetMeterSamples.source),
  ]);
  return {
    accounts: accounts.map((a) => ({
      workspaceId: a.workspaceId,
      accountId: a.accountId,
      hostId: a.hostId,
      authIndex: a.authIndex,
      provider: a.provider,
      label: a.label,
      status: a.status,
      detail: a.detail,
      state: a.state ?? null,
      updatedAt: a.updatedAt,
    })),
    meters: meters.map((m) => ({ ...m, usedPercent: Number(m.usedPercent) })),
  };
}

export interface AccountEventRow {
  id: number;
  accountId: string | null;
  authIndex: string | null;
  provider: string;
  kind: string;
  actor: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  detail: string | null;
  occurredAt: Date;
}

/** Account history, newest first, paged by id. Without authIndex: every account, plus proxy-wide changes. */
export async function readAccountEvents(
  db: Db,
  input: { workspaceIds: readonly string[]; authIndex?: string; provider?: string; beforeId?: number; since?: Date; limit?: number },
): Promise<AccountEventRow[]> {
  if (input.workspaceIds.length === 0) return [];
  const rows = await db
    .select()
    .from(budgetAccountEvents)
    .where(
      and(
        inArray(budgetAccountEvents.workspaceId, [...input.workspaceIds]),
        input.authIndex ? eq(budgetAccountEvents.authIndex, input.authIndex) : undefined,
        input.provider ? eq(budgetAccountEvents.provider, input.provider) : undefined,
        input.beforeId ? lt(budgetAccountEvents.id, input.beforeId) : undefined,
        input.since ? gte(budgetAccountEvents.occurredAt, input.since) : undefined,
      ),
    )
    .orderBy(desc(budgetAccountEvents.id))
    .limit(Math.min(500, Math.max(1, input.limit ?? 100)));
  return rows.map((r) => ({
    id: r.id,
    accountId: r.accountId,
    authIndex: r.authIndex,
    provider: r.provider,
    kind: r.kind,
    actor: r.actor,
    before: r.before ?? null,
    after: r.after ?? null,
    detail: r.detail,
    occurredAt: r.occurredAt,
  }));
}

export interface QuotaPointRow {
  windowName: string;
  windowMinutes: number | null;
  usedPercent: number;
  resetsAt: Date | null;
  observedAt: Date;
  source: string;
}

/**
 * One account's meter history (both sources), oldest first. Ranges past a
 * week come back one point per hour and window (the highest reading in it),
 * so 90 days stay a few thousand points.
 */
export async function readAccountQuotaHistory(
  db: Db,
  input: { workspaceIds: readonly string[]; authIndex: string; since: Date; window?: string; hourly?: boolean },
): Promise<QuotaPointRow[]> {
  if (input.workspaceIds.length === 0) return [];
  const where = and(
    inArray(budgetMeterSamples.workspaceId, [...input.workspaceIds]),
    eq(budgetMeterSamples.authIndex, input.authIndex),
    eq(budgetMeterSamples.model, ""),
    gte(budgetMeterSamples.observedAt, input.since),
    input.window ? eq(budgetMeterSamples.windowName, input.window) : undefined,
  );
  if (!input.hourly) {
    const rows = await db
      .select({
        windowName: budgetMeterSamples.windowName,
        windowMinutes: budgetMeterSamples.windowMinutes,
        usedPercent: budgetMeterSamples.usedPercent,
        resetsAt: budgetMeterSamples.resetsAt,
        observedAt: budgetMeterSamples.observedAt,
        source: budgetMeterSamples.source,
      })
      .from(budgetMeterSamples)
      .where(where)
      .orderBy(budgetMeterSamples.observedAt)
      .limit(20_000);
    return rows.map((r) => ({ ...r, usedPercent: Number(r.usedPercent) }));
  }
  const hour = sql<string>`date_trunc('hour', ${budgetMeterSamples.observedAt})`;
  const rows = await db
    .select({
      windowName: budgetMeterSamples.windowName,
      hour,
      windowMinutes: sql<number | null>`max(${budgetMeterSamples.windowMinutes})`,
      usedPercent: sql<number>`max(${budgetMeterSamples.usedPercent})`,
      resetsAt: sql<string | null>`max(${budgetMeterSamples.resetsAt})`,
      observedAt: sql<string>`max(${budgetMeterSamples.observedAt})`,
      source: sql<string>`min(${budgetMeterSamples.source})`,
    })
    .from(budgetMeterSamples)
    .where(where)
    .groupBy(budgetMeterSamples.windowName, hour)
    .orderBy(hour)
    .limit(20_000);
  return rows.map((r) => ({
    windowName: r.windowName,
    windowMinutes: r.windowMinutes === null ? null : Number(r.windowMinutes),
    usedPercent: Number(r.usedPercent),
    resetsAt: r.resetsAt ? new Date(r.resetsAt) : null,
    observedAt: new Date(r.observedAt),
    source: r.source,
  }));
}

export interface AccountRunRow {
  bobSessionId: string;
  title: string | null;
  runId: string | null;
  runStatus: string | null;
  workItemId: string | null;
  workItemTitle: string | null;
  models: string[];
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  firstAt: Date;
  lastAt: Date;
}

/** The Bob runs this account served since `since`, most tokens first. */
export async function readAccountTopRuns(
  db: Db,
  input: { workspaceIds: readonly string[]; authIndex: string; since: Date; limit?: number },
): Promise<AccountRunRow[]> {
  if (input.workspaceIds.length === 0) return [];
  const sum = (column: AnyPgColumn) => sql<string>`sum(${column})::bigint`;
  const rows = await db
    .select({
      bobSessionId: budgetSessionLinks.bobSessionId,
      models: sql<string[]>`array_agg(distinct ${budgetSessionUsage.model})`,
      requests: sql<number>`sum(${budgetSessionUsage.requests})::int`,
      failed: sql<number>`sum(${budgetSessionUsage.failed})::int`,
      inputTokens: sum(budgetSessionUsage.inputTokens),
      outputTokens: sum(budgetSessionUsage.outputTokens),
      reasoningTokens: sum(budgetSessionUsage.reasoningTokens),
      cacheReadTokens: sum(budgetSessionUsage.cacheReadTokens),
      cacheCreationTokens: sum(budgetSessionUsage.cacheCreationTokens),
      totalTokens: sum(budgetSessionUsage.totalTokens),
      firstAt: sql<string>`min(${budgetSessionUsage.firstAt})`,
      lastAt: sql<string>`max(${budgetSessionUsage.lastAt})`,
    })
    .from(budgetSessionUsage)
    .innerJoin(
      budgetSessionLinks,
      and(eq(budgetSessionLinks.workspaceId, budgetSessionUsage.workspaceId), eq(budgetSessionLinks.nativeSessionId, budgetSessionUsage.sessionId)),
    )
    .where(
      and(
        inArray(budgetSessionUsage.workspaceId, [...input.workspaceIds]),
        eq(budgetSessionUsage.authIndex, input.authIndex),
        gte(budgetSessionUsage.lastAt, input.since),
      ),
    )
    .groupBy(budgetSessionLinks.bobSessionId)
    .orderBy(sql`sum(${budgetSessionUsage.totalTokens}) desc`)
    .limit(Math.min(100, Math.max(1, input.limit ?? 20)));
  if (rows.length === 0) return [];

  // Run, title and work item for each Bob session; ids that are not uuids
  // (a forged link) simply find nothing.
  const sessionIds = rows.map((r) => r.bobSessionId).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const [sessions, runs] = sessionIds.length
    ? await Promise.all([
        db.select({ id: chatConversations.id, title: chatConversations.title }).from(chatConversations).where(inArray(chatConversations.id, sessionIds)),
        db
          .select({ id: agentRuns.id, sessionId: agentRuns.sessionId, status: agentRuns.status, workItemId: agentRuns.workItemId, workItemTitle: workItems.title })
          .from(agentRuns)
          .leftJoin(workItems, sql`${workItems.id}::text = ${agentRuns.workItemId}`)
          .where(inArray(agentRuns.sessionId, sessionIds)),
      ])
    : [[], []];
  const titles = new Map(sessions.map((s) => [s.id, s.title]));
  const runBySession = new Map(runs.map((r) => [r.sessionId, r]));
  return rows.map((r) => {
    const run = runBySession.get(r.bobSessionId);
    return {
      bobSessionId: r.bobSessionId,
      title: titles.get(r.bobSessionId) ?? null,
      runId: run?.id ?? null,
      runStatus: run?.status ?? null,
      workItemId: run?.workItemId ?? null,
      workItemTitle: run?.workItemTitle ?? null,
      models: (r.models ?? []).filter(Boolean).sort(),
      requests: Number(r.requests),
      failed: Number(r.failed),
      inputTokens: Number(r.inputTokens),
      outputTokens: Number(r.outputTokens),
      reasoningTokens: Number(r.reasoningTokens),
      cacheReadTokens: Number(r.cacheReadTokens),
      cacheCreationTokens: Number(r.cacheCreationTokens),
      totalTokens: Number(r.totalTokens),
      firstAt: new Date(r.firstAt),
      lastAt: new Date(r.lastAt),
    };
  });
}
