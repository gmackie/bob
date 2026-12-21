/**
 * Writes for BOB-76 budget telemetry, used by the ws-gateway.
 *
 * Runners send running totals, not increments. Every write here is an upsert
 * that takes the larger of the stored and received value per column, so
 * resending is harmless and a runner that restarted with an empty spool can
 * never shrink a total already recorded.
 */
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { AnyPgColumn, PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import {
  budgetAccountEvents,
  budgetAccounts,
  budgetDecisions,
  budgetMeterSamples,
  budgetPolicy,
  budgetPolicyChanges,
  budgetSessionLinks,
  budgetSessionUsage,
  budgetUsageDaily,
  budgetUsageLedger
  
} from "./budget-schema.js";
import { chatConversations, workItems } from "./schema.js";
import type { BudgetMeterJson, BudgetUsageSource } from "./budget-schema.js";

// Structural inputs: the gateway passes @bob/ws wire objects straight through.
export interface LedgerTokensInput {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
}

export interface UsageBucketInput {
  hour: string;
  authIndex: string;
  provider: string;
  model: string;
  source: BudgetUsageSource;
  requests: number;
  failed: number;
  tokens: LedgerTokensInput;
  /** Running totals like the tokens: the latency sum (ms) and a count per fixed bucket. */
  latency?: { sumMs: number; histogram: number[] };
}

export interface BobSessionInput {
  sessionId: string;
  authIndex: string;
  provider: string;
  model: string;
  requests: number;
  failed: number;
  tokens: LedgerTokensInput;
  firstAt: string;
  lastAt: string;
  metersFirst?: BudgetMeterJson[];
  metersLast?: BudgetMeterJson[];
}

export interface MeterAccountInput {
  id: string;
  provider: string;
  ref?: { authIndex?: string };
  meters?: BudgetMeterJson[];
  modelMeters?: Record<string, BudgetMeterJson[]>;
}


type Db = PgDatabase<PgQueryResultHKT, any, any>;

const MAX_ROWS = 2_000;
const LEDGER_SOURCES: ReadonlySet<string> = new Set(["bob", "interactive", "server"]);
const MAX_LATENCY_BUCKETS = 32;

const latencyValues = (latency: UsageBucketInput["latency"]) => ({
  latencyMsSum: Math.max(0, Math.round(latency?.sumMs ?? 0)),
  latencyHistogram: (latency?.histogram ?? []).slice(0, MAX_LATENCY_BUCKETS).map((n) => Math.max(0, Math.round(Number(n) || 0))),
});

/** Element-wise greatest() of two histograms, so a resend never shrinks a bucket. */
const greatestHistogram = (table: string) =>
  sql.raw(
    `coalesce((select array_agg(greatest(coalesce(a, 0), coalesce(b, 0)) order by n) from unnest(excluded.latency_histogram, ${table}.latency_histogram) with ordinality as h(a, b, n)), '{}')`,
  );

const tokenValues = (tokens: LedgerTokensInput) => ({
  inputTokens: Math.max(0, Math.round(tokens.input)),
  outputTokens: Math.max(0, Math.round(tokens.output)),
  reasoningTokens: Math.max(0, Math.round(tokens.reasoning)),
  cacheReadTokens: Math.max(0, Math.round(tokens.cacheRead)),
  cacheCreationTokens: Math.max(0, Math.round(tokens.cacheCreation)),
  totalTokens: Math.max(0, Math.round(tokens.total)),
});

const greatest = (table: string, column: string) => sql.raw(`greatest(excluded.${column}, ${table}.${column})`);

const counterSet = (table: string) => ({
  requests: greatest(table, "requests"),
  failed: greatest(table, "failed"),
  inputTokens: greatest(table, "input_tokens"),
  outputTokens: greatest(table, "output_tokens"),
  reasoningTokens: greatest(table, "reasoning_tokens"),
  cacheReadTokens: greatest(table, "cache_read_tokens"),
  cacheCreationTokens: greatest(table, "cache_creation_tokens"),
  totalTokens: greatest(table, "total_tokens"),
  updatedAt: sql`now()`,
});

function validTime(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at) : undefined;
}

export async function upsertUsageBuckets(
  db: Db,
  input: { workspaceId: string; hostId: string; buckets: readonly UsageBucketInput[] },
): Promise<number> {
  const rows = input.buckets.slice(0, MAX_ROWS).flatMap((bucket) => {
    const hour = validTime(bucket.hour);
    // The type says bob | interactive; the data came off a socket, so check anyway.
    if (!hour || !LEDGER_SOURCES.has(bucket.source)) return [];
    return [
      {
        workspaceId: input.workspaceId,
        hostId: input.hostId,
        hour,
        authIndex: bucket.authIndex,
        provider: bucket.provider,
        model: bucket.model,
        source: bucket.source,
        requests: Math.max(0, Math.round(bucket.requests)),
        failed: Math.max(0, Math.round(bucket.failed)),
        ...tokenValues(bucket.tokens),
        ...latencyValues(bucket.latency),
      },
    ];
  });
  if (rows.length === 0) return 0;
  await db
    .insert(budgetUsageLedger)
    .values(rows)
    .onConflictDoUpdate({
      target: [
        budgetUsageLedger.workspaceId,
        budgetUsageLedger.hostId,
        budgetUsageLedger.hour,
        budgetUsageLedger.authIndex,
        budgetUsageLedger.model,
        budgetUsageLedger.source,
      ],
      set: {
        ...counterSet("budget_usage_ledger"),
        latencyMsSum: greatest("budget_usage_ledger", "latency_ms_sum"),
        latencyHistogram: greatestHistogram("budget_usage_ledger"),
      },
    });
  return rows.length;
}

export async function upsertBobSessions(
  db: Db,
  input: { workspaceId: string; hostId: string; sessions: readonly BobSessionInput[] },
): Promise<number> {
  const rows = input.sessions.slice(0, MAX_ROWS).flatMap((session) => {
    const firstAt = validTime(session.firstAt);
    const lastAt = validTime(session.lastAt);
    if (!firstAt || !lastAt || !session.sessionId) return [];
    return [
      {
        workspaceId: input.workspaceId,
        hostId: input.hostId,
        sessionId: session.sessionId,
        authIndex: session.authIndex,
        provider: session.provider,
        model: session.model,
        requests: Math.max(0, Math.round(session.requests)),
        failed: Math.max(0, Math.round(session.failed)),
        ...tokenValues(session.tokens),
        firstAt,
        lastAt,
        metersFirst: session.metersFirst ?? null,
        metersLast: session.metersLast ?? null,
      },
    ];
  });
  if (rows.length === 0) return 0;
  await db
    .insert(budgetSessionUsage)
    .values(rows)
    .onConflictDoUpdate({
      target: [budgetSessionUsage.workspaceId, budgetSessionUsage.sessionId],
      set: {
        ...counterSet("budget_session_usage"),
        firstAt: sql.raw("least(excluded.first_at, budget_session_usage.first_at)"),
        lastAt: sql.raw("greatest(excluded.last_at, budget_session_usage.last_at)"),
        metersFirst: sql.raw(
          "case when excluded.first_at <= budget_session_usage.first_at then coalesce(excluded.meters_first, budget_session_usage.meters_first) else coalesce(budget_session_usage.meters_first, excluded.meters_first) end",
        ),
        metersLast: sql.raw(
          "case when excluded.last_at >= budget_session_usage.last_at then coalesce(excluded.meters_last, budget_session_usage.meters_last) else budget_session_usage.meters_last end",
        ),
      },
    });
  return rows.length;
}

/** One row per distinct observation; the same reading arriving on every heartbeat is stored once. */
export async function recordMeterSamples(
  db: Db,
  input: { workspaceId: string; hostId: string; accounts: readonly MeterAccountInput[] },
): Promise<number> {
  const rows: typeof budgetMeterSamples.$inferInsert[] = [];
  const push = (account: MeterAccountInput, model: string, meter: BudgetMeterJson) => {
    const observedAt = validTime(meter.observedAt);
    if (!observedAt || !Number.isFinite(meter.usedPercent)) return;
    rows.push({
      workspaceId: input.workspaceId,
      hostId: input.hostId,
      accountId: account.id,
      authIndex: account.ref?.authIndex ?? null,
      provider: account.provider,
      model,
      windowName: meter.window,
      windowMinutes: meter.windowMinutes ?? null,
      usedPercent: Math.min(100, Math.max(0, meter.usedPercent)),
      resetsAt: validTime(meter.resetsAt) ?? null,
      status: meter.status ?? null,
      observedAt,
    });
  };
  for (const account of input.accounts) {
    for (const meter of account.meters ?? []) push(account, "", meter);
    for (const [model, meters] of Object.entries(account.modelMeters ?? {})) {
      for (const meter of meters) push(account, model, meter);
    }
  }
  if (rows.length === 0) return 0;
  await db.insert(budgetMeterSamples).values(rows.slice(0, MAX_ROWS)).onConflictDoNothing();
  return Math.min(rows.length, MAX_ROWS);
}

/** One reading from the proxy host's quota poller, keyed by auth_index. */
export interface PollerMeterSampleInput {
  accountId: string;
  authIndex: string;
  provider: string;
  window: string;
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
  observedAt: string;
}

/** Poller readings as meter samples with source = poller; a reading already stored is skipped. */
export async function recordPollerMeterSamples(
  db: Db,
  input: { workspaceId: string; hostId: string; samples: readonly PollerMeterSampleInput[] },
): Promise<number> {
  const rows = input.samples.slice(0, MAX_ROWS).flatMap((sample) => {
    const observedAt = validTime(sample.observedAt);
    if (!observedAt || !Number.isFinite(sample.usedPercent) || !sample.authIndex || !sample.window) return [];
    return [
      {
        workspaceId: input.workspaceId,
        hostId: input.hostId,
        accountId: sample.accountId || sample.authIndex,
        authIndex: sample.authIndex,
        provider: sample.provider,
        model: "",
        windowName: sample.window,
        windowMinutes: sample.windowMinutes ?? null,
        usedPercent: Math.min(100, Math.max(0, sample.usedPercent)),
        resetsAt: validTime(sample.resetsAt) ?? null,
        status: null,
        observedAt,
        source: "poller" as const,
      },
    ];
  });
  if (rows.length === 0) return 0;
  await db.insert(budgetMeterSamples).values(rows).onConflictDoNothing();
  return rows.length;
}

// ---------------------------------------------------------------------------
// Phase 2: account states, policy, decisions, and the governor's read model.
// ---------------------------------------------------------------------------

export interface BudgetAccountInput {
  id: string;
  provider: string;
  label: string;
  status: string;
  detail?: string;
  ref?: { authIndex?: string };
}

export async function upsertBudgetAccounts(
  db: Db,
  input: { workspaceId: string; hostId: string; accounts: readonly BudgetAccountInput[] },
): Promise<number> {
  const rows = input.accounts.slice(0, 200).map((account) => ({
    workspaceId: input.workspaceId,
    accountId: account.id,
    hostId: input.hostId,
    authIndex: account.ref?.authIndex ?? null,
    provider: account.provider,
    label: account.label,
    status: account.status,
    detail: account.detail ?? null,
  }));
  if (rows.length === 0) return 0;
  await db
    .insert(budgetAccounts)
    .values(rows)
    .onConflictDoUpdate({
      target: [budgetAccounts.workspaceId, budgetAccounts.accountId],
      set: {
        hostId: sql.raw("excluded.host_id"),
        authIndex: sql.raw("excluded.auth_index"),
        provider: sql.raw("excluded.provider"),
        label: sql.raw("excluded.label"),
        status: sql.raw("excluded.status"),
        detail: sql.raw("excluded.detail"),
        updatedAt: sql`now()`,
      },
    });
  return rows.length;
}

/** One row of account history (budget_account_events). */
export interface AccountEventInput {
  workspaceId: string;
  hostId: string;
  accountId?: string | null;
  authIndex?: string | null;
  provider: string;
  kind: string;
  /** The user who acted; null when the proxy did it. */
  actor?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  detail?: string | null;
  occurredAt?: Date;
}

export interface AccountTransitionInput {
  kind: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  detail?: string;
}

const eventRow = (event: AccountEventInput) => ({
  workspaceId: event.workspaceId,
  hostId: event.hostId,
  accountId: event.accountId ?? null,
  authIndex: event.authIndex ?? null,
  provider: event.provider,
  kind: event.kind.slice(0, 60),
  actor: event.actor ?? null,
  before: event.before ?? null,
  after: event.after ?? null,
  detail: event.detail ? event.detail.slice(0, 500) : null,
  ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
});

/** Append account history rows (control actions, mostly). */
export async function recordAccountEvents(db: Db, events: readonly AccountEventInput[]): Promise<number> {
  const rows = events.slice(0, MAX_ROWS).map(eventRow);
  if (rows.length === 0) return 0;
  await db.insert(budgetAccountEvents).values(rows);
  return rows.length;
}

/**
 * Account states from a heartbeat, with history: each account's new state is
 * compared with the one stored, and every transition `diff` names becomes an
 * event, in the same transaction as the update. An account seen for the first
 * time is "added"; a row without a stored state (written before history
 * existed) takes the new state as its baseline silently. An unchanged
 * heartbeat writes no event.
 *
 * `settle`, when given, turns the incoming state into the one to store, with
 * the stored one in view (memory a single heartbeat lacks, such as a quota
 * band's hysteresis). It runs under the row lock, so two heartbeats cannot
 * both act on the same old state. The events written are returned, so the
 * caller can push about them after the commit.
 */
export async function recordAccountStates(
  db: Db,
  input: {
    workspaceId: string;
    hostId: string;
    accounts: ReadonlyArray<BudgetAccountInput & { state: Record<string, unknown> }>;
    diff: (before: Record<string, unknown>, after: Record<string, unknown>) => AccountTransitionInput[];
    settle?: (before: Record<string, unknown>, after: Record<string, unknown>) => Record<string, unknown>;
    now?: Date;
  },
): Promise<{ accounts: number; events: number; recorded: AccountEventInput[] }> {
  const accounts = input.accounts.slice(0, 200);
  if (accounts.length === 0) return { accounts: 0, events: 0, recorded: [] };
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ accountId: budgetAccounts.accountId, state: budgetAccounts.state })
      .from(budgetAccounts)
      .where(and(eq(budgetAccounts.workspaceId, input.workspaceId), inArray(budgetAccounts.accountId, accounts.map((a) => a.id))))
      .for("update");
    const prior = new Map(existing.map((row) => [row.accountId, row.state]));
    const events: AccountEventInput[] = [];
    const stored = new Map<string, Record<string, unknown>>();
    for (const account of accounts) {
      const base = { workspaceId: input.workspaceId, hostId: input.hostId, accountId: account.id, authIndex: account.ref?.authIndex ?? null, provider: account.provider, ...(input.now ? { occurredAt: input.now } : {}) };
      if (!prior.has(account.id)) {
        events.push({ ...base, kind: "added", after: { status: account.status } });
        continue;
      }
      const before = prior.get(account.id);
      if (!before) continue;
      const state = input.settle ? input.settle(before, account.state) : account.state;
      stored.set(account.id, state);
      for (const transition of input.diff(before, state)) {
        events.push({ ...base, kind: transition.kind, before: transition.before ?? null, after: transition.after ?? null, detail: transition.detail ?? null });
      }
    }
    await tx
      .insert(budgetAccounts)
      .values(
        accounts.map((account) => ({
          workspaceId: input.workspaceId,
          accountId: account.id,
          hostId: input.hostId,
          authIndex: account.ref?.authIndex ?? null,
          provider: account.provider,
          label: account.label,
          status: account.status,
          detail: account.detail ?? null,
          state: stored.get(account.id) ?? account.state,
        })),
      )
      .onConflictDoUpdate({
        target: [budgetAccounts.workspaceId, budgetAccounts.accountId],
        set: {
          hostId: sql.raw("excluded.host_id"),
          authIndex: sql.raw("excluded.auth_index"),
          provider: sql.raw("excluded.provider"),
          label: sql.raw("excluded.label"),
          status: sql.raw("excluded.status"),
          detail: sql.raw("excluded.detail"),
          state: sql.raw("excluded.state"),
          updatedAt: sql`now()`,
        },
      });
    if (events.length) await tx.insert(budgetAccountEvents).values(events.map(eventRow));
    return { accounts: accounts.length, events: events.length, recorded: events };
  });
}

const POLICY_ID = "default";

/** The stored policy as written; callers normalize it (normalizeBudgetPolicy in @bob/ws). */
export async function readBudgetPolicy(db: Db): Promise<{ policy: Record<string, unknown>; updatedAt: Date; updatedBy: string | null } | undefined> {
  const rows = await db.select().from(budgetPolicy).where(sql`${budgetPolicy.id} = ${POLICY_ID}`).limit(1);
  const row = rows[0];
  return row ? { policy: row.policy, updatedAt: row.updatedAt, updatedBy: row.updatedBy } : undefined;
}

/** Replace the policy and record the change with its author and note, atomically. */
export async function writeBudgetPolicy(
  db: Db,
  input: { policy: Record<string, unknown>; changedBy: string; note?: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const before = await tx.select().from(budgetPolicy).where(sql`${budgetPolicy.id} = ${POLICY_ID}`).for("update");
    await tx
      .insert(budgetPolicy)
      .values({ id: POLICY_ID, policy: input.policy, updatedBy: input.changedBy })
      .onConflictDoUpdate({ target: budgetPolicy.id, set: { policy: input.policy, updatedBy: input.changedBy, updatedAt: sql`now()` } });
    await tx.insert(budgetPolicyChanges).values({
      changedBy: input.changedBy,
      before: before[0]?.policy ?? {},
      after: input.policy,
      note: input.note ?? null,
    });
  });
}

export interface BudgetPolicyChangeRow {
  id: number;
  changedBy: string | null;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  note: string | null;
  changedAt: Date;
}

/** The policy's change log, newest first: who changed it, from what, to what, and why. */
export async function readBudgetPolicyChanges(db: Db, input: { limit?: number; beforeId?: number } = {}): Promise<BudgetPolicyChangeRow[]> {
  const limit = Math.min(200, Math.max(1, input.limit ?? 30));
  const rows = await db
    .select()
    .from(budgetPolicyChanges)
    .where(input.beforeId ? lt(budgetPolicyChanges.id, input.beforeId) : undefined)
    .orderBy(sql`${budgetPolicyChanges.id} desc`)
    .limit(limit);
  return rows.map((row) => ({ id: row.id, changedBy: row.changedBy, before: row.before, after: row.after, note: row.note, changedAt: row.changedAt }));
}

export async function recordBudgetDecision(
  db: Db,
  input: { enforce: boolean; mode: string; totalSlots: number; legacyBudget?: number; dispatched?: number; verdict: Record<string, unknown>; inputs: Record<string, unknown> },
): Promise<void> {
  await db.insert(budgetDecisions).values({
    enforce: input.enforce,
    mode: input.mode,
    totalSlots: input.totalSlots,
    legacyBudget: input.legacyBudget ?? null,
    dispatched: input.dispatched ?? null,
    verdict: input.verdict,
    inputs: input.inputs,
  });
}

/** Raw rows the governor's read model is built from (see assembleBudgetState in @bob/ws). */
export interface BudgetStateRows {
  accounts: { accountId: string; provider: string; label: string; status: string; detail: string | null; authIndex: string | null; updatedAt: Date }[];
  meters: { accountId: string; authIndex?: string | null; windowName: string; windowMinutes: number | null; usedPercent: number; resetsAt: Date | null; status: string | null; observedAt: Date; source?: string }[];
  ledger: { hour: Date; authIndex: string; provider: string; model: string; source: string; requests: number; failed: number; inputTokens: number; outputTokens: number; reasoningTokens: number; cacheReadTokens: number; cacheCreationTokens: number; totalTokens: number }[];
  sessions: { sessionId: string; authIndex: string; provider: string; model: string; requests: number; inputTokens: number; outputTokens: number; reasoningTokens: number; cacheReadTokens: number; cacheCreationTokens: number; totalTokens: number; firstAt: Date; lastAt: Date }[];
}

// Time filters use typed comparisons: a Date inside a raw sql`` template reaches
// node-postgres as Date.toString(), which Postgres rejects (PGlite accepts it).
export async function readBudgetStateRows(db: Db, input: { now: Date; ledgerHours?: number; sessionDays?: number; accountMaxAgeHours?: number }): Promise<BudgetStateRows> {
  const now = input.now.getTime();
  const ledgerSince = new Date(now - (input.ledgerHours ?? 26) * 3_600_000);
  const sessionSince = new Date(now - (input.sessionDays ?? 7) * 86_400_000);
  const accountSince = new Date(now - (input.accountMaxAgeHours ?? 24) * 3_600_000);
  const [accounts, meters, ledger, sessions] = await Promise.all([
    db.select().from(budgetAccounts).where(gte(budgetAccounts.updatedAt, accountSince)),
    db
      .select()
      .from(budgetMeterSamples)
      .where(and(eq(budgetMeterSamples.model, ""), gte(budgetMeterSamples.observedAt, new Date(now - 8 * 86_400_000))))
      .orderBy(budgetMeterSamples.observedAt),
    db.select().from(budgetUsageLedger).where(gte(budgetUsageLedger.hour, ledgerSince)),
    db.select().from(budgetSessionUsage).where(gte(budgetSessionUsage.lastAt, sessionSince)),
  ]);
  return {
    accounts: accounts.map((a) => ({ accountId: a.accountId, provider: a.provider, label: a.label, status: a.status, detail: a.detail, authIndex: a.authIndex, updatedAt: a.updatedAt })),
    meters: meters.map((m) => ({ accountId: m.accountId, authIndex: m.authIndex, windowName: m.windowName, windowMinutes: m.windowMinutes, usedPercent: m.usedPercent, resetsAt: m.resetsAt, status: m.status, observedAt: m.observedAt, source: m.source })),
    ledger: ledger.map((l) => ({ hour: l.hour, authIndex: l.authIndex, provider: l.provider, model: l.model, source: l.source, requests: l.requests, failed: l.failed, inputTokens: l.inputTokens, outputTokens: l.outputTokens, reasoningTokens: l.reasoningTokens, cacheReadTokens: l.cacheReadTokens, cacheCreationTokens: l.cacheCreationTokens, totalTokens: l.totalTokens })),
    sessions: sessions.map((s) => ({ sessionId: s.sessionId, authIndex: s.authIndex, provider: s.provider, model: s.model, requests: s.requests, inputTokens: s.inputTokens, outputTokens: s.outputTokens, reasoningTokens: s.reasoningTokens, cacheReadTokens: s.cacheReadTokens, cacheCreationTokens: s.cacheCreationTokens, totalTokens: s.totalTokens, firstAt: s.firstAt, lastAt: s.lastAt })),
  };
}

export interface BudgetDecisionSummary {
  id: number;
  decidedAt: Date;
  enforce: boolean;
  mode: string;
  totalSlots: number;
  legacyBudget: number | null;
  byProvider: Record<string, { slots: number; targetConcurrent: number; active: number }>;
  reasons: { accountId: string; reasons: string[]; slots: number }[];
}

/** The most recent decisions, trimmed to what the dashboard's "why" feed shows. */
export async function readRecentBudgetDecisions(db: Db, limit = 48): Promise<BudgetDecisionSummary[]> {
  const rows = await db.select().from(budgetDecisions).orderBy(sql`${budgetDecisions.decidedAt} desc`).limit(Math.min(500, Math.max(1, limit)));
  return rows.map((row) => {
    const verdict = row.verdict as { byProvider?: BudgetDecisionSummary["byProvider"]; accounts?: { accountId: string; reasons?: string[]; slots?: number }[] };
    return {
      id: row.id,
      decidedAt: row.decidedAt,
      enforce: row.enforce,
      mode: row.mode,
      totalSlots: row.totalSlots,
      legacyBudget: row.legacyBudget,
      byProvider: verdict.byProvider ?? {},
      reasons: (verdict.accounts ?? []).map((a) => ({ accountId: a.accountId, reasons: a.reasons ?? [], slots: a.slots ?? 0 })),
    };
  });
}

// ---------------------------------------------------------------------------
// Phase 6: run links and per-work-item cost rows.
// ---------------------------------------------------------------------------

export interface SessionLinkInput {
  nativeSessionId: string;
  bobSessionId: string;
  linkedAt: string;
}

export async function upsertSessionLinks(db: Db, input: { workspaceId: string; links: readonly SessionLinkInput[] }): Promise<number> {
  const rows = input.links.slice(0, MAX_ROWS).flatMap((link) => {
    const linkedAt = validTime(link.linkedAt);
    return linkedAt && link.nativeSessionId && link.bobSessionId
      ? [{ workspaceId: input.workspaceId, nativeSessionId: link.nativeSessionId, bobSessionId: link.bobSessionId, linkedAt }]
      : [];
  });
  if (rows.length === 0) return 0;
  await db
    .insert(budgetSessionLinks)
    .values(rows)
    .onConflictDoUpdate({
      target: [budgetSessionLinks.workspaceId, budgetSessionLinks.nativeSessionId],
      set: { bobSessionId: sql.raw("excluded.bob_session_id"), linkedAt: sql.raw("excluded.linked_at") },
    });
  return rows.length;
}

/** What served one Bob run session, per serving account and model. */
export interface RunProxyUsageRow {
  authIndex: string;
  provider: string;
  model: string;
  /** The account's masked label as the runner last reported it; null when it was never reported. */
  accountLabel: string | null;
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

/**
 * Proxy usage for one Bob run session (chat_conversations.id): its agent CLI
 * sessions as the proxy saw them, through the session links, summed per
 * serving account and model. Empty when the run did not go through the proxy
 * or its usage has not been collected.
 */
export async function readRunProxyUsage(db: Db, input: { workspaceId: string; bobSessionId: string }): Promise<RunProxyUsageRow[]> {
  const sum = (column: AnyPgColumn) => sql<string>`sum(${column})::bigint`;
  const rows = await db
    .select({
      authIndex: budgetSessionUsage.authIndex,
      provider: budgetSessionUsage.provider,
      model: budgetSessionUsage.model,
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
    .from(budgetSessionLinks)
    .innerJoin(
      budgetSessionUsage,
      and(eq(budgetSessionUsage.workspaceId, budgetSessionLinks.workspaceId), eq(budgetSessionUsage.sessionId, budgetSessionLinks.nativeSessionId)),
    )
    .where(and(eq(budgetSessionLinks.workspaceId, input.workspaceId), eq(budgetSessionLinks.bobSessionId, input.bobSessionId)))
    .groupBy(budgetSessionUsage.authIndex, budgetSessionUsage.provider, budgetSessionUsage.model);
  if (rows.length === 0) return [];

  const labels = new Map<string, string>();
  const accounts = await db
    .select({ authIndex: budgetAccounts.authIndex, label: budgetAccounts.label, updatedAt: budgetAccounts.updatedAt })
    .from(budgetAccounts)
    .where(eq(budgetAccounts.workspaceId, input.workspaceId))
    .orderBy(budgetAccounts.updatedAt);
  // Oldest first, so the latest report of an auth_index wins.
  for (const account of accounts) {
    if (account.authIndex) labels.set(account.authIndex, account.label);
  }

  return rows
    .map((r) => ({
      authIndex: r.authIndex,
      provider: r.provider,
      model: r.model,
      accountLabel: labels.get(r.authIndex) ?? null,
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
    }))
    .sort((a, b) => a.firstAt.getTime() - b.firstAt.getTime());
}

/** One row per (work item, serving account): the tokens its runs spent, with the item's facts. */
export interface WorkItemCostRow {
  workItemId: string;
  projectId: string | null;
  title: string;
  status: string;
  externalProvider: string | null;
  updatedAt: Date;
  authIndex: string;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  firstAt: Date;
  lastAt: Date;
}

/** Spend joined proxy session → link → Bob run session → work item, for runs active since `since`. */
export async function readWorkItemCostRows(db: Db, input: { since: Date }): Promise<WorkItemCostRow[]> {
  const sum = (column: AnyPgColumn) => sql<string>`sum(${column})::bigint`;
  const rows = await db
    .select({
      workItemId: workItems.id,
      projectId: workItems.projectId,
      title: workItems.title,
      status: workItems.status,
      externalProvider: workItems.externalProvider,
      updatedAt: workItems.updatedAt,
      authIndex: budgetSessionUsage.authIndex,
      sessions: sql<number>`count(*)::int`,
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
    .innerJoin(chatConversations, sql`${chatConversations.id}::text = ${budgetSessionLinks.bobSessionId}`)
    .innerJoin(workItems, eq(workItems.id, chatConversations.workItemId))
    .where(gte(budgetSessionUsage.lastAt, input.since))
    .groupBy(workItems.id, workItems.projectId, workItems.title, workItems.status, workItems.externalProvider, workItems.updatedAt, budgetSessionUsage.authIndex);
  return rows.map((r) => ({
    workItemId: r.workItemId,
    projectId: r.projectId ?? null,
    title: r.title,
    status: r.status,
    externalProvider: r.externalProvider ?? null,
    updatedAt: new Date(r.updatedAt ?? 0),
    authIndex: r.authIndex,
    sessions: Number(r.sessions),
    inputTokens: Number(r.inputTokens),
    outputTokens: Number(r.outputTokens),
    reasoningTokens: Number(r.reasoningTokens),
    cacheReadTokens: Number(r.cacheReadTokens),
    cacheCreationTokens: Number(r.cacheCreationTokens),
    totalTokens: Number(r.totalTokens),
    firstAt: new Date(r.firstAt),
    lastAt: new Date(r.lastAt),
  }));
}

// ---------------------------------------------------------------------------
// Retention (provider accounts, 0048): hourly ledger rows and raw meter samples
// are kept for 90 days; older hourly rows roll up into budget_usage_daily,
// which is kept for good.
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const startOfUtcDay = (at: Date) => new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);

/** Element-wise sum of two histograms in SQL, for merging into a daily row. */
const sumHistogram = (table: string) =>
  sql.raw(
    `coalesce((select array_agg(coalesce(a, 0) + coalesce(b, 0) order by n) from unnest(excluded.latency_histogram, ${table}.latency_histogram) with ordinality as h(a, b, n)), '{}')`,
  );
const additive = (table: string, column: string) => sql.raw(`${table}.${column} + excluded.${column}`);

export interface BudgetRetentionResult {
  /** UTC days rolled up in this run. */
  days: string[];
  hourlyRowsRolledUp: number;
  dailyRowsWritten: number;
  meterSamplesDeleted: number;
}

/**
 * Roll hourly ledger rows older than `keepDays` (whole UTC days) into daily
 * rows, delete them, and delete meter samples older than `keepDays`. Each day
 * is one transaction: its rollup and the deletion of its hourly rows commit
 * together, so a crash can neither lose nor double-count a day. At most
 * `maxDays` days per run, oldest first, so a backlog drains over a few runs.
 */
export async function applyBudgetRetention(
  db: Db,
  input: { now: Date; keepDays?: number; maxDays?: number },
): Promise<BudgetRetentionResult> {
  const keepDays = input.keepDays ?? 90;
  const cutoff = new Date(startOfUtcDay(input.now).getTime() - keepDays * DAY_MS);
  const result: BudgetRetentionResult = { days: [], hourlyRowsRolledUp: 0, dailyRowsWritten: 0, meterSamplesDeleted: 0 };

  const [oldest] = await db
    .select({ hour: sql<string>`min(${budgetUsageLedger.hour})` })
    .from(budgetUsageLedger)
    .where(lt(budgetUsageLedger.hour, cutoff));
  let day = oldest?.hour ? startOfUtcDay(new Date(oldest.hour)) : undefined;
  for (let n = 0; day && day < cutoff && n < (input.maxDays ?? 7); n += 1) {
    const from = day;
    const to = new Date(from.getTime() + DAY_MS);
    const written = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(budgetUsageLedger)
        .where(and(gte(budgetUsageLedger.hour, from), lt(budgetUsageLedger.hour, to)))
        .for("update");
      if (rows.length === 0) return { hourly: 0, daily: 0 };
      const dayKey = from.toISOString().slice(0, 10);
      type DailyRollup = typeof budgetUsageDaily.$inferInsert & {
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
      };
      const daily = new Map<string, DailyRollup>();
      for (const row of rows) {
        const key = [row.workspaceId, row.hostId, row.authIndex, row.model, row.source].join("\u0000");
        const into = daily.get(key) ?? {
          workspaceId: row.workspaceId,
          hostId: row.hostId,
          day: dayKey,
          authIndex: row.authIndex,
          provider: row.provider,
          model: row.model,
          source: row.source,
          requests: 0,
          failed: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          totalTokens: 0,
          latencyMsSum: 0,
          latencyHistogram: [],
        };
        into.requests += row.requests;
        into.failed += row.failed;
        into.inputTokens += Number(row.inputTokens);
        into.outputTokens += Number(row.outputTokens);
        into.reasoningTokens += Number(row.reasoningTokens);
        into.cacheReadTokens += Number(row.cacheReadTokens);
        into.cacheCreationTokens += Number(row.cacheCreationTokens);
        into.totalTokens += Number(row.totalTokens);
        into.latencyMsSum += Number(row.latencyMsSum);
        (row.latencyHistogram ?? []).forEach((count, i) => {
          into.latencyHistogram[i] = (into.latencyHistogram[i] ?? 0) + Number(count);
        });
        daily.set(key, into);
      }
      const values = [...daily.values()];
      for (let i = 0; i < values.length; i += 500) {
        await tx
          .insert(budgetUsageDaily)
          .values(values.slice(i, i + 500))
          .onConflictDoUpdate({
            target: [budgetUsageDaily.workspaceId, budgetUsageDaily.hostId, budgetUsageDaily.day, budgetUsageDaily.authIndex, budgetUsageDaily.model, budgetUsageDaily.source],
            set: {
              requests: additive("budget_usage_daily", "requests"),
              failed: additive("budget_usage_daily", "failed"),
              inputTokens: additive("budget_usage_daily", "input_tokens"),
              outputTokens: additive("budget_usage_daily", "output_tokens"),
              reasoningTokens: additive("budget_usage_daily", "reasoning_tokens"),
              cacheReadTokens: additive("budget_usage_daily", "cache_read_tokens"),
              cacheCreationTokens: additive("budget_usage_daily", "cache_creation_tokens"),
              totalTokens: additive("budget_usage_daily", "total_tokens"),
              latencyMsSum: additive("budget_usage_daily", "latency_ms_sum"),
              latencyHistogram: sumHistogram("budget_usage_daily"),
              updatedAt: sql`now()`,
            },
          });
      }
      await tx.delete(budgetUsageLedger).where(and(gte(budgetUsageLedger.hour, from), lt(budgetUsageLedger.hour, to)));
      return { hourly: rows.length, daily: values.length };
    });
    if (written.hourly > 0) result.days.push(from.toISOString().slice(0, 10));
    result.hourlyRowsRolledUp += written.hourly;
    result.dailyRowsWritten += written.daily;
    day = to;
  }

  const sampleCutoff = new Date(input.now.getTime() - keepDays * DAY_MS);
  const deleted = await db
    .delete(budgetMeterSamples)
    .where(lt(budgetMeterSamples.observedAt, sampleCutoff))
    .returning({ observedAt: budgetMeterSamples.observedAt });
  result.meterSamplesDeleted = deleted.length;
  return result;
}
