// BOB-76 subscription budget telemetry. DDL: drizzle/0038_budget_telemetry.sql.
import { sql } from "drizzle-orm";
import { bigint, index, integer, pgTable, primaryKey } from "drizzle-orm/pg-core";

/** Who made a request through the proxy: Bob agent runs, Bob server-side inference, or anyone else. */
export type BudgetUsageSource = "bob" | "interactive" | "server";

export interface BudgetMeterJson {
  window: string;
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
  status?: string;
  observedAt: string;
}

export const budgetMeterSamples = pgTable(
  "budget_meter_samples",
  (t) => ({
    workspaceId: t.uuid().notNull(),
    hostId: t.text().notNull(),
    accountId: t.text().notNull(),
    authIndex: t.text(),
    provider: t.text().notNull(),
    model: t.text().notNull().default(""),
    windowName: t.text().notNull(),
    windowMinutes: t.integer(),
    usedPercent: t.real().notNull(),
    resetsAt: t.timestamp({ withTimezone: true }),
    status: t.text(),
    observedAt: t.timestamp({ withTimezone: true }).notNull(),
    receivedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
    // 0048: rate-limit headers, or the proxy host's quota poller.
    source: t.text().$type<"header" | "poller">().notNull().default("header"),
  }),
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.accountId, t.model, t.windowName, t.observedAt] }),
    index("budget_meter_samples_recent_idx").on(t.workspaceId, t.provider, t.observedAt),
    index("budget_meter_samples_auth_idx").on(t.workspaceId, t.authIndex, t.observedAt),
  ],
);

const tokenColumns = () => ({
  requests: integer().notNull().default(0),
  failed: integer().notNull().default(0),
  inputTokens: bigint({ mode: "number" }).notNull().default(0),
  outputTokens: bigint({ mode: "number" }).notNull().default(0),
  reasoningTokens: bigint({ mode: "number" }).notNull().default(0),
  cacheReadTokens: bigint({ mode: "number" }).notNull().default(0),
  cacheCreationTokens: bigint({ mode: "number" }).notNull().default(0),
  totalTokens: bigint({ mode: "number" }).notNull().default(0),
});

const latencyColumns = () => ({
  latencyMsSum: bigint({ mode: "number" }).notNull().default(0),
  /** Count per fixed latency bucket; bounds in @bob/ws LATENCY_BUCKET_BOUNDS_MS. */
  latencyHistogram: integer().array().notNull().default(sql`'{}'`),
});

export const budgetUsageLedger = pgTable(
  "budget_usage_ledger",
  (t) => ({
    workspaceId: t.uuid().notNull(),
    hostId: t.text().notNull(),
    hour: t.timestamp({ withTimezone: true }).notNull(),
    authIndex: t.text().notNull(),
    provider: t.text().notNull(),
    model: t.text().notNull(),
    source: t.text().$type<BudgetUsageSource>().notNull(),
    ...tokenColumns(),
    ...latencyColumns(),
    updatedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
  }),
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.hostId, t.hour, t.authIndex, t.model, t.source] }),
    index("budget_usage_ledger_hour_idx").on(t.workspaceId, t.hour),
  ],
);

// Provider accounts (0048). DDL: drizzle/0048_provider_accounts.sql.
export const budgetUsageDaily = pgTable(
  "budget_usage_daily",
  (t) => ({
    workspaceId: t.uuid().notNull(),
    hostId: t.text().notNull(),
    day: t.date({ mode: "string" }).notNull(),
    authIndex: t.text().notNull(),
    provider: t.text().notNull(),
    model: t.text().notNull(),
    source: t.text().$type<BudgetUsageSource>().notNull(),
    ...tokenColumns(),
    ...latencyColumns(),
    updatedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
  }),
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.hostId, t.day, t.authIndex, t.model, t.source] }),
    index("budget_usage_daily_day_idx").on(t.workspaceId, t.day),
  ],
);

export const budgetAccountEvents = pgTable(
  "budget_account_events",
  (t) => ({
    id: t.bigserial({ mode: "number" }).primaryKey(),
    workspaceId: t.uuid().notNull(),
    hostId: t.text().notNull(),
    accountId: t.text(),
    authIndex: t.text(),
    provider: t.text().notNull(),
    kind: t.text().notNull(),
    /** The user who took a control action; null when the proxy did it. */
    actor: t.text(),
    before: t.jsonb().$type<Record<string, unknown>>(),
    after: t.jsonb().$type<Record<string, unknown>>(),
    detail: t.text(),
    occurredAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
  }),
  (t) => [
    index("budget_account_events_account_idx").on(t.workspaceId, t.authIndex, t.occurredAt),
    index("budget_account_events_recent_idx").on(t.workspaceId, t.occurredAt),
  ],
);

export const budgetSessionUsage = pgTable(
  "budget_session_usage",
  (t) => ({
    workspaceId: t.uuid().notNull(),
    hostId: t.text().notNull(),
    sessionId: t.text().notNull(),
    authIndex: t.text().notNull(),
    provider: t.text().notNull(),
    model: t.text().notNull(),
    ...tokenColumns(),
    firstAt: t.timestamp({ withTimezone: true }).notNull(),
    lastAt: t.timestamp({ withTimezone: true }).notNull(),
    metersFirst: t.jsonb().$type<BudgetMeterJson[]>(),
    metersLast: t.jsonb().$type<BudgetMeterJson[]>(),
    updatedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
  }),
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.sessionId] }),
    index("budget_session_usage_last_idx").on(t.workspaceId, t.lastAt),
  ],
);

// BOB-76 Phase 2. DDL: drizzle/0039_budget_governor.sql.
export const budgetAccounts = pgTable(
  "budget_accounts",
  (t) => ({
    workspaceId: t.uuid().notNull(),
    accountId: t.text().notNull(),
    hostId: t.text().notNull(),
    authIndex: t.text(),
    provider: t.text().notNull(),
    label: t.text().notNull(),
    status: t.text().notNull(),
    detail: t.text(),
    /** 0048: the last observed transition state, compared with the next heartbeat. */
    state: t.jsonb().$type<Record<string, unknown>>(),
    updatedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
  }),
  (t) => [primaryKey({ columns: [t.workspaceId, t.accountId] })],
);

export const budgetPolicy = pgTable("budget_policy", (t) => ({
  id: t.text().primaryKey(),
  policy: t.jsonb().$type<Record<string, unknown>>().notNull(),
  updatedBy: t.text(),
  updatedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
}));

export const budgetPolicyChanges = pgTable("budget_policy_changes", (t) => ({
  id: t.bigserial({ mode: "number" }).primaryKey(),
  changedBy: t.text(),
  before: t.jsonb().$type<Record<string, unknown>>().notNull(),
  after: t.jsonb().$type<Record<string, unknown>>().notNull(),
  note: t.text(),
  changedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
}));

export const budgetDecisions = pgTable(
  "budget_decisions",
  (t) => ({
    id: t.bigserial({ mode: "number" }).primaryKey(),
    decidedAt: t.timestamp({ withTimezone: true }).defaultNow().notNull(),
    enforce: t.boolean().notNull(),
    mode: t.text().notNull(),
    totalSlots: t.integer().notNull(),
    legacyBudget: t.integer(),
    dispatched: t.integer(),
    verdict: t.jsonb().$type<Record<string, unknown>>().notNull(),
    inputs: t.jsonb().$type<Record<string, unknown>>().notNull(),
  }),
  (t) => [index("budget_decisions_decided_at_idx").on(t.decidedAt)],
);

// BOB-76 Phase 6. DDL: drizzle/0040_budget_session_links.sql.
export const budgetSessionLinks = pgTable(
  "budget_session_links",
  (t) => ({
    workspaceId: t.uuid().notNull(),
    nativeSessionId: t.text().notNull(),
    bobSessionId: t.text().notNull(),
    linkedAt: t.timestamp({ withTimezone: true }).notNull(),
  }),
  (t) => [primaryKey({ columns: [t.workspaceId, t.nativeSessionId] }), index("budget_session_links_bob_idx").on(t.bobSessionId)],
);
