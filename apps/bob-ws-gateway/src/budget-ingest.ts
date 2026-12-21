/**
 * BOB-76: persist subscription budget telemetry sent by runner daemons.
 *
 * Messages are typed but not validated on the socket, so everything here is
 * re-checked field by field and rebuilt from known fields only: a daemon bug
 * (or a forged frame) can neither store a stray field such as an API key nor
 * write a partial oversized batch.
 */
import type { AccountEventInput, AccountTransitionInput, BobSessionInput, BudgetAccountInput, MeterAccountInput, PollerMeterSampleInput, SessionLinkInput, UsageBucketInput, upsertUsageBuckets } from "@bob/db";
import { accountEventState, diffAccountEventState, readAccountEventState, settleAccountEventState, type AccountAlertEvent, type ProxyAccountWire, type ProxyCooldownWire } from "@bob/ws";

/** The database handle the @bob/db budget store writes through. */
export type BudgetDb = Parameters<typeof upsertUsageBuckets>[0];
import type { HostSnapshotWire } from "@bob/ws";

export interface BudgetStore {
  upsertUsageBuckets(db: BudgetDb, input: { workspaceId: string; hostId: string; buckets: UsageBucketInput[] }): Promise<number>;
  upsertBobSessions(db: BudgetDb, input: { workspaceId: string; hostId: string; sessions: BobSessionInput[] }): Promise<number>;
  recordMeterSamples(db: BudgetDb, input: { workspaceId: string; hostId: string; accounts: MeterAccountInput[] }): Promise<number>;
  upsertBudgetAccounts(db: BudgetDb, input: { workspaceId: string; hostId: string; accounts: BudgetAccountInput[] }): Promise<number>;
  upsertSessionLinks(db: BudgetDb, input: { workspaceId: string; links: SessionLinkInput[] }): Promise<number>;
  recordPollerMeterSamples(db: BudgetDb, input: { workspaceId: string; hostId: string; samples: PollerMeterSampleInput[] }): Promise<number>;
  recordAccountStates(
    db: BudgetDb,
    input: {
      workspaceId: string;
      hostId: string;
      accounts: Array<BudgetAccountInput & { state: Record<string, unknown> }>;
      diff: (before: Record<string, unknown>, after: Record<string, unknown>) => AccountTransitionInput[];
      settle?: (before: Record<string, unknown>, after: Record<string, unknown>) => Record<string, unknown>;
    },
  ): Promise<{ accounts: number; events: number; recorded?: AccountEventInput[] }>;
}

interface Scope {
  workspaceId: string;
  hostId: string;
}

const MAX_ROWS = 5_000;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = 200): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
const counter = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
const time = (value: unknown): string | undefined =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;

function tokens(value: unknown): UsageBucketInput["tokens"] | undefined {
  if (!isRecord(value)) return undefined;
  const out = {
    input: counter(value.input),
    output: counter(value.output),
    reasoning: counter(value.reasoning),
    cacheRead: counter(value.cacheRead),
    cacheCreation: counter(value.cacheCreation),
    total: counter(value.total),
  };
  return Object.values(out).every((n) => n !== undefined) ? (out as UsageBucketInput["tokens"]) : undefined;
}

function meters(value: unknown): MeterAccountInput["meters"] {
  if (!Array.isArray(value)) return undefined;
  const out = value.flatMap((meter) => {
    if (!isRecord(meter)) return [];
    const window = text(meter.window, 40);
    const observedAt = time(meter.observedAt);
    const usedPercent = typeof meter.usedPercent === "number" && Number.isFinite(meter.usedPercent) ? meter.usedPercent : undefined;
    if (!window || !observedAt || usedPercent === undefined) return [];
    const windowMinutes = counter(meter.windowMinutes);
    const resetsAt = time(meter.resetsAt);
    const status = text(meter.status, 40);
    return [{ window, usedPercent, observedAt, ...(windowMinutes !== undefined ? { windowMinutes } : {}), ...(resetsAt ? { resetsAt } : {}), ...(status ? { status } : {}) }];
  });
  return out.length ? out : undefined;
}

const MAX_LATENCY_BUCKETS = 32;

function latencyOf(value: unknown): UsageBucketInput["latency"] {
  if (!isRecord(value)) return undefined;
  const sumMs = counter(value.sumMs);
  if (sumMs === undefined || !Array.isArray(value.histogram) || value.histogram.length > MAX_LATENCY_BUCKETS) return undefined;
  const histogram = value.histogram.map(counter);
  if (histogram.some((n) => n === undefined)) return undefined;
  return { sumMs, histogram: histogram as number[] };
}

function bucketOf(value: unknown): UsageBucketInput | undefined {
  if (!isRecord(value)) return undefined;
  const hour = time(value.hour);
  const authIndex = text(value.authIndex);
  const provider = text(value.provider, 40);
  const model = text(value.model);
  const source = value.source === "bob" || value.source === "interactive" || value.source === "server" ? value.source : undefined;
  const requests = counter(value.requests);
  const failed = counter(value.failed);
  const t = tokens(value.tokens);
  if (!hour || !authIndex || !provider || !model || !source || requests === undefined || failed === undefined || !t) return undefined;
  const latency = latencyOf(value.latency);
  return { hour, authIndex, provider, model, source, requests, failed, tokens: t, ...(latency ? { latency } : {}) };
}

function sessionOf(value: unknown): BobSessionInput | undefined {
  if (!isRecord(value)) return undefined;
  const sessionId = text(value.sessionId);
  const authIndex = text(value.authIndex);
  const provider = text(value.provider, 40);
  const model = text(value.model);
  const requests = counter(value.requests);
  const failed = counter(value.failed);
  const t = tokens(value.tokens);
  const firstAt = time(value.firstAt);
  const lastAt = time(value.lastAt);
  if (!sessionId || !authIndex || !provider || !model || requests === undefined || failed === undefined || !t || !firstAt || !lastAt) return undefined;
  const metersFirst = meters(value.metersFirst);
  const metersLast = meters(value.metersLast);
  return { sessionId, authIndex, provider, model, requests, failed, tokens: t, firstAt, lastAt, ...(metersFirst ? { metersFirst } : {}), ...(metersLast ? { metersLast } : {}) };
}

export async function ingestBudgetUsage(db: BudgetDb, store: BudgetStore, scope: Scope, message: { buckets?: unknown; sessions?: unknown; links?: unknown }): Promise<void> {
  const rawBuckets = Array.isArray(message.buckets) ? message.buckets : [];
  const rawSessions = Array.isArray(message.sessions) ? message.sessions : [];
  const rawLinks = Array.isArray(message.links) ? message.links : [];
  if (rawBuckets.length > MAX_ROWS || rawSessions.length > MAX_ROWS || rawLinks.length > MAX_ROWS) throw new Error("budget_usage has too many rows");
  const buckets = rawBuckets.map(bucketOf).filter((b): b is UsageBucketInput => b !== undefined);
  const sessions = rawSessions.map(sessionOf).filter((s): s is BobSessionInput => s !== undefined);
  if (buckets.length) await store.upsertUsageBuckets(db, { ...scope, buckets });
  if (sessions.length) await store.upsertBobSessions(db, { ...scope, sessions });
  const links = rawLinks.flatMap((value): SessionLinkInput[] => {
    if (!isRecord(value)) return [];
    const nativeSessionId = text(value.nativeSessionId, 128);
    const bobSessionId = text(value.bobSessionId, 128);
    const linkedAt = time(value.linkedAt);
    return nativeSessionId && bobSessionId && linkedAt ? [{ nativeSessionId, bobSessionId, linkedAt }] : [];
  });
  if (links.length) await store.upsertSessionLinks(db, { workspaceId: scope.workspaceId, links });
}

export async function ingestMeterSamples(db: BudgetDb, store: BudgetStore, scope: Scope, snapshot: HostSnapshotWire): Promise<void> {
  const accounts = (snapshot.proxy?.accounts ?? []).flatMap((account): MeterAccountInput[] => {
    const id = text(account.id);
    const provider = text(account.provider, 40);
    if (!id || !provider) return [];
    const accountMeters = meters(account.meters);
    const modelMeters: Record<string, NonNullable<MeterAccountInput["meters"]>> = {};
    for (const [model, list] of Object.entries(account.modelMeters ?? {}).slice(0, 50)) {
      const parsed = meters(list);
      if (parsed && text(model)) modelMeters[model] = parsed;
    }
    if (!accountMeters && Object.keys(modelMeters).length === 0) return [];
    const authIndex = text(account.ref?.authIndex);
    return [{ id, provider, ...(authIndex ? { ref: { authIndex } } : {}), ...(accountMeters ? { meters: accountMeters } : {}), ...(Object.keys(modelMeters).length ? { modelMeters } : {}) }];
  });
  if (accounts.length) await store.recordMeterSamples(db, { ...scope, accounts });
}

/** The transition-relevant fields of a heartbeat account, checked; nothing else reaches the stored state. */
function eventAccountOf(account: Record<string, unknown>, status: ProxyAccountWire["status"]): ProxyAccountWire {
  const cooldowns = Array.isArray(account.cooldowns)
    ? account.cooldowns.slice(0, 100).flatMap((value): ProxyCooldownWire[] => {
        if (!isRecord(value)) return [];
        const scope = text(value.scope, 40);
        const retryAt = time(value.retryAt);
        if (!scope || !retryAt) return [];
        const model = text(value.model, 200);
        const reason = text(value.reason, 120);
        const httpStatus = counter(value.httpStatus);
        const backoffLevel = counter(value.backoffLevel);
        return [{ scope, retryAt, ...(model ? { model } : {}), ...(reason ? { reason } : {}), ...(httpStatus ? { httpStatus } : {}), ...(backoffLevel !== undefined ? { backoffLevel } : {}) }];
      })
    : undefined;
  const token = isRecord(account.token) ? account.token : undefined;
  const refreshError = token && isRecord(token.refreshError) ? token.refreshError : undefined;
  const code = refreshError ? text(refreshError.code, 80) : undefined;
  const cooldownUntil = time(account.cooldownUntil);
  const cooldownReason = text(account.cooldownReason, 120);
  const lastRefreshAt = time(account.lastRefreshAt);
  // Weekly quota and token timing feed the account pushes (account-events.ts).
  const accountMeters = meters(account.meters);
  const modelMeters: Record<string, NonNullable<ProxyAccountWire["meters"]>> = {};
  if (isRecord(account.modelMeters)) {
    for (const [model, list] of Object.entries(account.modelMeters).slice(0, 50)) {
      const parsed = meters(list);
      if (parsed && text(model)) modelMeters[model] = parsed;
    }
  }
  const expiresAt = token ? time(token.expiresAt) : undefined;
  const renewalState = token ? text(token.renewalState, 40) : undefined;
  return {
    id: "",
    provider: "",
    label: "",
    status,
    requests24h: { success: 0, failed: 0 },
    ...(cooldownUntil ? { cooldownUntil } : {}),
    ...(cooldownReason ? { cooldownReason } : {}),
    ...(lastRefreshAt ? { lastRefreshAt } : {}),
    ...(cooldowns?.length ? { cooldowns } : {}),
    ...(accountMeters ? { meters: accountMeters } : {}),
    ...(Object.keys(modelMeters).length ? { modelMeters } : {}),
    ...(token
      ? {
          token: {
            ...(typeof token.requiresSignIn === "boolean" ? { requiresSignIn: token.requiresSignIn } : {}),
            ...(refreshError ? { refreshError: code ? { code } : {} } : {}),
            ...(expiresAt ? { expiresAt } : {}),
            ...(renewalState ? { renewalState } : {}),
          },
        }
      : {}),
  };
}

/** Compare two stored states; a baseline that cannot be read yields no events. */
function diffStates(before: Record<string, unknown>, after: Record<string, unknown>): AccountTransitionInput[] {
  const previous = readAccountEventState(before);
  const next = readAccountEventState(after);
  return previous && next ? diffAccountEventState(previous, next) : [];
}

/** The state to store, with the memory the stored one carries (quota hysteresis, token arming). */
function settleStates(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
  const previous = readAccountEventState(before);
  const next = readAccountEventState(after);
  return previous && next ? (settleAccountEventState(previous, next) as unknown as Record<string, unknown>) : after;
}

/**
 * Latest state of every proxy account on the heartbeat, metered or not, and
 * one history event per transition since the last heartbeat (none when
 * nothing changed). Returns the events written, with each account's label,
 * for the account pushes.
 */
export async function ingestAccountStates(db: BudgetDb, store: BudgetStore, scope: Scope, snapshot: HostSnapshotWire, now = new Date()): Promise<AccountAlertEvent[]> {
  const statuses = new Set(["ready", "cooldown", "disabled", "error"]);
  const accounts = (snapshot.proxy?.accounts ?? []).slice(0, 200).flatMap((account): Array<BudgetAccountInput & { state: Record<string, unknown> }> => {
    const id = text(account.id);
    const provider = text(account.provider, 40);
    const label = text(account.label) ?? "account";
    const status = typeof account.status === "string" && statuses.has(account.status) ? account.status : undefined;
    if (!id || !provider || !status) return [];
    const authIndex = text(account.ref?.authIndex);
    const detail = text(account.detail, 300);
    const state = accountEventState(eventAccountOf(account as unknown as Record<string, unknown>, status as ProxyAccountWire["status"]), now);
    return [{ id, provider, label, status, ...(detail ? { detail } : {}), ...(authIndex ? { ref: { authIndex } } : {}), state: state as unknown as Record<string, unknown> }];
  });
  if (accounts.length === 0) return [];
  const result = await store.recordAccountStates(db, { ...scope, accounts, diff: diffStates, settle: settleStates });
  const labels = new Map(accounts.map((a) => [a.id, a.label]));
  return (result.recorded ?? []).map((event) => ({
    kind: event.kind,
    provider: event.provider,
    label: (event.accountId ? labels.get(event.accountId) : undefined) ?? "account",
    accountId: event.accountId ?? null,
    authIndex: event.authIndex ?? null,
    after: event.after ?? null,
    detail: event.detail ?? null,
  }));
}

/** Readings from the proxy host's quota poller (budget_quota), rebuilt field by field. */
export async function ingestQuotaSamples(db: BudgetDb, store: BudgetStore, scope: Scope, message: { samples?: unknown }): Promise<number> {
  const raw = Array.isArray(message.samples) ? message.samples : [];
  if (raw.length > MAX_ROWS) throw new Error("budget_quota has too many rows");
  const samples = raw.flatMap((value): PollerMeterSampleInput[] => {
    if (!isRecord(value)) return [];
    const authIndex = text(value.authIndex, 64);
    const accountId = text(value.accountId) ?? authIndex;
    const provider = text(value.provider, 40);
    const window = text(value.window, 80);
    const observedAt = time(value.observedAt);
    const usedPercent = typeof value.usedPercent === "number" && Number.isFinite(value.usedPercent) ? value.usedPercent : undefined;
    if (!authIndex || !accountId || !provider || !window || !observedAt || usedPercent === undefined) return [];
    const windowMinutes = counter(value.windowMinutes);
    const resetsAt = time(value.resetsAt);
    return [{ accountId, authIndex, provider, window, usedPercent, observedAt, ...(windowMinutes ? { windowMinutes } : {}), ...(resetsAt ? { resetsAt } : {}) }];
  });
  return samples.length ? store.recordPollerMeterSamples(db, { ...scope, samples }) : 0;
}
