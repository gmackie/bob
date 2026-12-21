/**
 * Fixtures for the provider-account views. Made-up identities only: masked
 * labels as the runner sends them, plus deliberately unmasked or token-like
 * strings where a test proves they never reach the page. None is a real
 * credential.
 */
import type { HostSnapshotWire, ProxyAccountWire, ProxyClientPoolsWire } from "../../index.js";

import type { AccountDetailWire, AccountSummaryWire, AccountUsageWire } from "../accounts-model.js";

export const NOW = new Date("2026-12-20T12:00:00.000Z");
export const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();
export const H = 3_600_000;
export const D = 24 * H;

export const IDX_A = "0123456789abcdef";
export const IDX_B = "fedcba9876543210";
export const IDX_C = "00112233aabbccdd";

/** Fake fingerprints (64 hex), not hashes of anything. */
export const FP_BOB = "b".repeat(64);
export const FP_SERVER = "5".repeat(64);
export const FP_OTHER = "0".repeat(64);

/** A string shaped like a token, to prove it is scrubbed. Not a credential; assembled so no scanner reads it as one. */
export const FAKE_TOKEN = ["sk", "ant", "ort01", "Q".repeat(40)].join("-");
/** Shaped like a JWT, assembled the same way. */
export const FAKE_JWT = ["ey" + "J".repeat(20), "e".repeat(24), "s".repeat(16)].join(".");

export function summary(over: Partial<AccountSummaryWire> = {}): AccountSummaryWire {
  return {
    accountId: "claude-a.json",
    authIndex: IDX_A,
    provider: "claude",
    label: "a…@example.com",
    status: "ready",
    hostId: "labnuc",
    updatedAt: iso(-2 * 60_000),
    stale: false,
    cooldowns: [],
    requiresSignIn: false,
    meters: [
      { window: "weekly", windowMinutes: 10_080, usedPercent: 58, resetsAt: iso(2 * D), observedAt: iso(-5 * 60_000), source: "poller" },
      { window: "seven_day_fable", usedPercent: 31, resetsAt: iso(2 * D), observedAt: iso(-5 * 60_000), source: "poller" },
      { window: "5h", windowMinutes: 300, usedPercent: 12, resetsAt: iso(3 * H), observedAt: iso(-60_000), source: "header" },
    ],
    usage24h: { requests: 214, failed: 2, totalTokens: 1_200_000, byCaller: { bob: { requests: 200, totalTokens: 1_000_000 }, interactive: { requests: 14, totalTokens: 200_000 } } },
    ...over,
  };
}

export function accountB(over: Partial<AccountSummaryWire> = {}): AccountSummaryWire {
  return summary({
    accountId: "claude-b.json",
    authIndex: IDX_B,
    label: "b…@example.com",
    status: "cooldown",
    cooldowns: [{ scope: "credential", retryAt: iso(12 * 60_000), reason: "quota", httpStatus: 429 }],
    meters: [
      { window: "weekly", windowMinutes: 10_080, usedPercent: 91, resetsAt: iso(5 * D), observedAt: iso(-5 * 60_000), source: "poller" },
      { window: "5h", windowMinutes: 300, usedPercent: 100, resetsAt: iso(2 * H), observedAt: iso(-60_000), source: "header" },
    ],
    usage24h: { requests: 486, failed: 20, totalTokens: 2_000_000, byCaller: { interactive: { requests: 486, totalTokens: 2_000_000 } } },
    ...over,
  });
}

export function codex(over: Partial<AccountSummaryWire> = {}): AccountSummaryWire {
  return summary({
    accountId: "codex-c.json",
    authIndex: IDX_C,
    provider: "codex",
    label: "c…@example.com",
    meters: [{ window: "weekly", windowMinutes: 10_080, usedPercent: 20, resetsAt: iso(4 * D), observedAt: iso(-5 * 60_000), source: "poller" }],
    usage24h: { requests: 10, failed: 0, totalTokens: 50_000, byCaller: { server: { requests: 10, totalTokens: 50_000 } } },
    ...over,
  });
}

export function usageRow(over: Partial<AccountUsageWire> = {}): AccountUsageWire {
  return {
    key: "claude-opus-5-5",
    provider: "claude",
    requests: 100,
    failed: 1,
    inputTokens: 40_000,
    outputTokens: 10_000,
    reasoningTokens: 0,
    cacheReadTokens: 900_000,
    cacheCreationTokens: 50_000,
    totalTokens: 1_000_000,
    latency: { p50Ms: 5_000, p95Ms: 10_000, meanMs: 4_000, histogram: [10, 20, 60, 9, 1] },
    ...over,
  };
}

export function detail(over: Partial<AccountDetailWire> = {}): AccountDetailWire {
  return {
    at: NOW.toISOString(),
    range: "7d",
    account: summary(),
    usageByModel: [usageRow(), usageRow({ key: "claude-sonnet-5", requests: 20, failed: 0, totalTokens: 100_000, inputTokens: 5_000, outputTokens: 5_000, cacheReadTokens: 90_000, cacheCreationTokens: 0 })],
    usageByCaller: [usageRow({ key: "bob", totalTokens: 900_000 }), usageRow({ key: "interactive", totalTokens: 200_000, requests: 20 })],
    failures: { requests: 120, failed: 1, rate: 1 / 120 },
    latency: { p50Ms: 5_000, p95Ms: 10_000, meanMs: 4_000, histogram: [10, 20, 60, 9, 1] },
    recentEvents: [],
    ...over,
  };
}

export function liveAccount(over: Partial<ProxyAccountWire> = {}): ProxyAccountWire {
  return {
    id: "claude-a.json",
    provider: "claude",
    label: "a…@example.com",
    status: "ready",
    requests24h: { success: 212, failed: 2 },
    ref: { name: "claude-a.json", authIndex: IDX_A },
    plan: { rateLimitTier: "default_claude_max_20x", organizationType: "claude_max", subscriptionActiveStart: "2026-01-02T00:00:00.000Z" },
    token: { expiresAt: iso(8 * H), nextRefreshAt: iso(6 * H), renewalState: "healthy" },
    routing: { priority: 5, weight: 2, note: "primary", excludedModels: ["claude-haiku-5"], disableCooling: false, clientPools: ["bob-runs"] },
    inFlight: 1,
    ...over,
  };
}

export function snapshot(accounts: ProxyAccountWire[] = [liveAccount()], over: Partial<NonNullable<HostSnapshotWire["proxy"]>> = {}): HostSnapshotWire {
  return {
    schemaVersion: 1,
    hostId: "labnuc",
    daemonVersion: "1.0.0",
    queueDepth: 0,
    checkedAt: NOW.toISOString(),
    providers: [],
    proxy: {
      origin: "http://proxy.internal:8317",
      reachable: true,
      checkedAt: NOW.toISOString(),
      accounts,
      inFlight: { total: 1, byProvider: { claude: 1 } },
      callers: { bob: [FP_BOB], server: [FP_SERVER] },
      ...over,
    },
  };
}

export function poolsDoc(over: Partial<ProxyClientPoolsWire> = {}): ProxyClientPoolsWire {
  return { pools: [], clientKeyCount: 6, knownFingerprints: [FP_BOB, FP_SERVER, FP_OTHER], stats: {}, ...over };
}
