/**
 * What the accounts.* RPCs answer with (2026-12-20 plan, Phase 2). They live
 * here, not in @bob/api, so the web and the phone can read the same shapes
 * without importing the server; @bob/api's handler re-exports them.
 *
 * Labels are the runner's masked account names; nothing here holds an email,
 * a key or a token.
 */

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
