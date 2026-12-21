/**
 * Provider accounts API (2026-12-20 plan, Phase 2): what the provider and
 * account pages read. Owner-only like the budget cockpit, and scoped to the
 * workspaces the caller owns: these pages show how a subscription is spent.
 *
 * - accounts.list: every account's state, newest meter per window (header or
 *   poller), cooldowns and the last 24 hours of usage by caller.
 * - accounts.detail: one account over a range: usage by model and caller,
 *   failures, p50/p95 latency, recent history.
 * - accounts.usage: usage grouped by model, caller, hour or day.
 * - accounts.events: account history, newest first, paged.
 * - accounts.quotaHistory: one account's meter history from both sources.
 * - accounts.topRuns: the Bob runs one account served.
 *
 * Labels are the runner's masked account names; nothing here holds an email,
 * a key or a token.
 */
import { TRPCError } from "@trpc/server";
import {
  and,
  eq,
  rangeStart,
  readAccountEvents,
  readAccountQuotaHistory,
  readAccountsOverview,
  readAccountTopRuns,
  readAccountUsage,
  type AccountEventRow,
  type AccountRange,
  type AccountStateRow,
  type AccountUsageGroup,
  type AccountUsageRow,
  type LatestMeterRow,
} from "@bob/db";
import { db } from "@bob/db/client";
import { workspaceMembers } from "@bob/db/schema";
import { latencyQuantile, readAccountEventState } from "@bob/ws";

export interface AccountsCtx {
  userId: string;
}

/** The caller's owned workspaces; refuses anyone who owns none. */
async function ownedWorkspaceIds(userId: string): Promise<string[]> {
  const rows = await db.query.workspaceMembers.findMany({
    where: and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner")),
    columns: { workspaceId: true },
  });
  const ids = [...new Set(rows.map((row) => row.workspaceId))];
  if (ids.length === 0) throw new TRPCError({ code: "FORBIDDEN", message: "Provider accounts are owner-only." });
  return ids;
}

export interface AccountMeterWire {
  window: string;
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
  status?: string;
  observedAt: string;
  source: "header" | "poller";
}

export interface AccountUsageWire {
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
  latency: { p50Ms: number | null; p95Ms: number | null; meanMs: number | null; histogram: number[] };
}

export interface AccountSummaryWire {
  accountId: string;
  authIndex: string | null;
  provider: string;
  label: string;
  status: string;
  detail?: string;
  hostId: string;
  updatedAt: string;
  /** No heartbeat for this account in the last 24 hours. */
  stale: boolean;
  cooldowns: Array<{ scope: string; model?: string; retryAt: string; reason?: string; httpStatus?: number }>;
  requiresSignIn: boolean;
  refreshError?: string;
  meters: AccountMeterWire[];
  usage24h: { requests: number; failed: number; totalTokens: number; byCaller: Record<string, { requests: number; totalTokens: number }> };
}

export interface AccountEventWire {
  id: number;
  accountId: string | null;
  authIndex: string | null;
  provider: string;
  kind: string;
  actor: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  detail: string | null;
  occurredAt: string;
}

const meterWire = (m: LatestMeterRow): AccountMeterWire => ({
  window: m.windowName,
  ...(m.windowMinutes ? { windowMinutes: m.windowMinutes } : {}),
  usedPercent: m.usedPercent,
  ...(m.resetsAt ? { resetsAt: m.resetsAt.toISOString() } : {}),
  ...(m.status ? { status: m.status } : {}),
  observedAt: m.observedAt.toISOString(),
  source: m.source === "poller" ? "poller" : "header",
});

export function usageWire(row: AccountUsageRow): AccountUsageWire {
  const counted = row.latencyHistogram.reduce((sum, n) => sum + n, 0);
  return {
    key: row.key,
    provider: row.provider,
    requests: row.requests,
    failed: row.failed,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    totalTokens: row.totalTokens,
    latency: {
      p50Ms: latencyQuantile(row.latencyHistogram, 0.5),
      p95Ms: latencyQuantile(row.latencyHistogram, 0.95),
      meanMs: counted > 0 ? Math.round(row.latencyMsSum / counted) : null,
      histogram: row.latencyHistogram,
    },
  };
}

const eventWire = (e: AccountEventRow): AccountEventWire => ({ ...e, occurredAt: e.occurredAt.toISOString() });

function summarize(
  account: AccountStateRow,
  meters: readonly LatestMeterRow[],
  usage: readonly AccountUsageRow[],
  now: Date,
): AccountSummaryWire {
  const state = readAccountEventState(account.state);
  const mine = meters.filter((m) => m.accountId === account.accountId || (account.authIndex !== null && m.accountKey === account.authIndex));
  // One reading per window: the newest, whichever source it came from.
  const byWindow = new Map<string, LatestMeterRow>();
  for (const m of mine) {
    const seen = byWindow.get(m.windowName);
    if (!seen || m.observedAt > seen.observedAt) byWindow.set(m.windowName, m);
  }
  const usage24h = { requests: 0, failed: 0, totalTokens: 0, byCaller: {} as Record<string, { requests: number; totalTokens: number }> };
  for (const row of usage) {
    const [authIndex, caller] = row.key.split("\u0000");
    if (!account.authIndex || authIndex !== account.authIndex || !caller) continue;
    usage24h.requests += row.requests;
    usage24h.failed += row.failed;
    usage24h.totalTokens += row.totalTokens;
    const into = (usage24h.byCaller[caller] ??= { requests: 0, totalTokens: 0 });
    into.requests += row.requests;
    into.totalTokens += row.totalTokens;
  }
  return {
    accountId: account.accountId,
    authIndex: account.authIndex,
    provider: account.provider,
    label: account.label,
    status: account.status,
    ...(account.detail ? { detail: account.detail } : {}),
    hostId: account.hostId,
    updatedAt: account.updatedAt.toISOString(),
    stale: now.getTime() - account.updatedAt.getTime() > 24 * 3_600_000,
    cooldowns: Object.entries(state?.cooldowns ?? {})
      .map(([key, c]) => {
        const [scope, model] = key.split("|");
        return {
          scope: scope || "credential",
          ...(model ? { model } : {}),
          retryAt: c.retryAt,
          ...(c.reason ? { reason: c.reason } : {}),
          ...(c.httpStatus ? { httpStatus: c.httpStatus } : {}),
        };
      })
      .filter((c) => Date.parse(c.retryAt) > now.getTime()),
    requiresSignIn: state?.requiresSignIn === true,
    ...(state?.refreshError ? { refreshError: state.refreshError } : {}),
    meters: [...byWindow.values()].sort((a, b) => a.windowName.localeCompare(b.windowName)).map(meterWire),
    usage24h,
  };
}

/** One account's usage by caller since `since`, keyed `authIndex\0caller` for summarize(). */
async function usageByCaller(workspaceIds: string[], since: Date, authIndex: string): Promise<AccountUsageRow[]> {
  const rows = await readAccountUsage(db, { workspaceIds, since, by: "caller", authIndex });
  return rows.map((row) => ({ ...row, key: `${authIndex}\u0000${row.key}` }));
}

export async function accountsList(ctx: AccountsCtx): Promise<Record<string, unknown>> {
  const workspaceIds = await ownedWorkspaceIds(ctx.userId);
  const now = new Date();
  const overview = await readAccountsOverview(db, { workspaceIds, now });
  const since = rangeStart("24h", now);
  const authIndexes = [...new Set(overview.accounts.map((a) => a.authIndex).filter((idx): idx is string => Boolean(idx)))];
  const usage = (await Promise.all(authIndexes.map((authIndex) => usageByCaller(workspaceIds, since, authIndex)))).flat();
  return {
    at: now.toISOString(),
    accounts: overview.accounts.map((account) => summarize(account, overview.meters, usage, now)),
  };
}

export async function accountsDetail(ctx: AccountsCtx, input: { authIndex: string; range: AccountRange }): Promise<Record<string, unknown>> {
  const workspaceIds = await ownedWorkspaceIds(ctx.userId);
  const now = new Date();
  const since = rangeStart(input.range, now);
  const [overview, byModel, byCaller, events, usage24h] = await Promise.all([
    readAccountsOverview(db, { workspaceIds, now, authIndex: input.authIndex }),
    readAccountUsage(db, { workspaceIds, since, by: "model", authIndex: input.authIndex }),
    readAccountUsage(db, { workspaceIds, since, by: "caller", authIndex: input.authIndex }),
    readAccountEvents(db, { workspaceIds, authIndex: input.authIndex, limit: 50 }),
    usageByCaller(workspaceIds, rangeStart("24h", now), input.authIndex),
  ]);
  // The most recently reported row for this auth_index is the account.
  const account = [...overview.accounts].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
  if (!account) throw new TRPCError({ code: "NOT_FOUND", message: "No such provider account" });
  const total = byCaller.reduce(
    (sum, row) => {
      sum.requests += row.requests;
      sum.failed += row.failed;
      row.latencyHistogram.forEach((n, i) => {
        sum.histogram[i] = (sum.histogram[i] ?? 0) + n;
      });
      sum.latencyMsSum += row.latencyMsSum;
      return sum;
    },
    { requests: 0, failed: 0, histogram: [] as number[], latencyMsSum: 0 },
  );
  const latency = usageWire({ key: "all", provider: account.provider, requests: total.requests, failed: total.failed, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, latencyMsSum: total.latencyMsSum, latencyHistogram: total.histogram }).latency;
  return {
    at: now.toISOString(),
    range: input.range,
    account: summarize(account, overview.meters, usage24h, now),
    usageByModel: byModel.map(usageWire),
    usageByCaller: byCaller.map(usageWire),
    failures: { requests: total.requests, failed: total.failed, rate: total.requests > 0 ? total.failed / total.requests : 0 },
    latency,
    recentEvents: events.map(eventWire),
  };
}

export async function accountsUsage(
  ctx: AccountsCtx,
  input: { range: AccountRange; by: AccountUsageGroup; authIndex?: string; provider?: string },
): Promise<Record<string, unknown>> {
  const workspaceIds = await ownedWorkspaceIds(ctx.userId);
  const now = new Date();
  const rows = await readAccountUsage(db, {
    workspaceIds,
    since: rangeStart(input.range, now),
    by: input.by,
    ...(input.authIndex ? { authIndex: input.authIndex } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
  });
  return { at: now.toISOString(), range: input.range, by: input.by, rows: rows.map(usageWire) };
}

export async function accountsEvents(
  ctx: AccountsCtx,
  input: { authIndex?: string; provider?: string; beforeId?: number; limit?: number },
): Promise<Record<string, unknown>> {
  const workspaceIds = await ownedWorkspaceIds(ctx.userId);
  const limit = Math.min(200, Math.max(1, input.limit ?? 50));
  const events = await readAccountEvents(db, {
    workspaceIds,
    limit,
    ...(input.authIndex ? { authIndex: input.authIndex } : {}),
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.beforeId ? { beforeId: input.beforeId } : {}),
  });
  return { events: events.map(eventWire), nextBeforeId: events.length === limit ? (events.at(-1)?.id ?? null) : null };
}

export async function accountsQuotaHistory(
  ctx: AccountsCtx,
  input: { authIndex: string; range: AccountRange; window?: string },
): Promise<Record<string, unknown>> {
  const workspaceIds = await ownedWorkspaceIds(ctx.userId);
  const now = new Date();
  // Past a week, one point per hour and window keeps 90 days to a few thousand points.
  const hourly = input.range === "30d" || input.range === "90d";
  const points = await readAccountQuotaHistory(db, {
    workspaceIds,
    authIndex: input.authIndex,
    since: rangeStart(input.range, now),
    hourly,
    ...(input.window ? { window: input.window } : {}),
  });
  return {
    at: now.toISOString(),
    range: input.range,
    resolution: hourly ? "hour" : "raw",
    points: points.map((p) => ({
      window: p.windowName,
      ...(p.windowMinutes ? { windowMinutes: p.windowMinutes } : {}),
      usedPercent: p.usedPercent,
      ...(p.resetsAt ? { resetsAt: p.resetsAt.toISOString() } : {}),
      observedAt: p.observedAt.toISOString(),
      source: p.source === "poller" ? "poller" : "header",
    })),
  };
}

export async function accountsTopRuns(
  ctx: AccountsCtx,
  input: { authIndex: string; range: AccountRange; limit?: number },
): Promise<Record<string, unknown>> {
  const workspaceIds = await ownedWorkspaceIds(ctx.userId);
  const now = new Date();
  const runs = await readAccountTopRuns(db, {
    workspaceIds,
    authIndex: input.authIndex,
    since: rangeStart(input.range, now),
    ...(input.limit ? { limit: input.limit } : {}),
  });
  return {
    at: now.toISOString(),
    range: input.range,
    runs: runs.map((r) => ({ ...r, firstAt: r.firstAt.toISOString(), lastAt: r.lastAt.toISOString() })),
  };
}
