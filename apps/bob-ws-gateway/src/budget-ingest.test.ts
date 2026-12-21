import { describe, expect, it, vi } from "vitest";

import { ingestAccountStates, ingestBudgetUsage, ingestMeterSamples, ingestQuotaSamples, type BudgetStore } from "./budget-ingest";

const WS = "4b0f8e5e-3a5c-4a52-9a7a-5d1d6c0b9f01";
const tokens = { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheCreation: 4, total: 10 };
const bucket = { hour: "2026-11-14T20:00:00.000Z", authIndex: "a1", provider: "claude", model: "m", source: "bob", requests: 1, failed: 0, tokens };
const session = { sessionId: "s", authIndex: "a1", provider: "claude", model: "m", requests: 1, failed: 0, tokens, firstAt: bucket.hour, lastAt: bucket.hour };

function store(): BudgetStore & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = { buckets: [], sessions: [], meters: [], accounts: [], links: [], poller: [] };
  return {
    calls,
    upsertUsageBuckets: vi.fn(async (_db, input) => (calls.buckets!.push(input), input.buckets.length)),
    upsertBobSessions: vi.fn(async (_db, input) => (calls.sessions!.push(input), input.sessions.length)),
    recordMeterSamples: vi.fn(async (_db, input) => (calls.meters!.push(input), input.accounts.length)),
    upsertBudgetAccounts: vi.fn(async (_db, input) => (calls.accounts!.push(input), input.accounts.length)),
    upsertSessionLinks: vi.fn(async (_db, input) => (calls.links!.push(input), input.links.length)),
    recordPollerMeterSamples: vi.fn(async (_db, input) => (calls.poller!.push(input), input.samples.length)),
    recordAccountStates: vi.fn(async (_db, input) => {
      const { diff: _diff, settle: _settle, ...rest } = input;
      calls.accounts!.push(rest);
      return { accounts: input.accounts.length, events: 0, recorded: [] };
    }),
  };
}

describe("ingestBudgetUsage", () => {
  it("passes well-formed buckets and sessions to the store under the daemon's workspace and host", async () => {
    const s = store();
    await ingestBudgetUsage({} as never, s, { workspaceId: WS, hostId: "hetzner-bob" }, { buckets: [bucket], sessions: [session] });
    expect(s.calls.buckets).toEqual([{ workspaceId: WS, hostId: "hetzner-bob", buckets: [bucket] }]);
    expect(s.calls.sessions).toEqual([{ workspaceId: WS, hostId: "hetzner-bob", sessions: [session] }]);
  });

  it("drops malformed rows and never calls the store with an empty batch", async () => {
    const s = store();
    await ingestBudgetUsage({} as never, s, { workspaceId: WS, hostId: "h" }, {
      buckets: [null, "x", { ...bucket, source: "someone-else" }, { ...bucket, tokens: "lots" }, { ...bucket, requests: -1 }],
      sessions: "not a list",
    });
    expect(s.calls.buckets).toEqual([]);
    expect(s.calls.sessions).toEqual([]);
  });

  it("refuses oversized messages instead of writing part of them", async () => {
    const s = store();
    const many = Array.from({ length: 5_001 }, () => bucket);
    await expect(ingestBudgetUsage({} as never, s, { workspaceId: WS, hostId: "h" }, { buckets: many, sessions: [] })).rejects.toThrow(/too many/);
    expect(s.calls.buckets).toEqual([]);
  });

  it("drops fields it does not know rather than storing them", async () => {
    const s = store();
    await ingestBudgetUsage({} as never, s, { workspaceId: WS, hostId: "h" }, { buckets: [{ ...bucket, api_key: "sk-leak" }], sessions: [] });
    expect(JSON.stringify(s.calls.buckets)).not.toContain("sk-leak");
  });
});

describe("ingestMeterSamples", () => {
  it("records meters of the proxy accounts in a host snapshot and ignores snapshots without them", async () => {
    const s = store();
    const accounts = [{ id: "auth-0", provider: "claude", meters: [{ window: "weekly", usedPercent: 47, observedAt: bucket.hour }] }];
    await ingestMeterSamples({} as never, s, { workspaceId: WS, hostId: "h" }, { proxy: { accounts } } as never);
    await ingestMeterSamples({} as never, s, { workspaceId: WS, hostId: "h" }, { proxy: { accounts: [{ id: "k", provider: "kimi" }] } } as never);
    await ingestMeterSamples({} as never, s, { workspaceId: WS, hostId: "h" }, {} as never);
    expect(s.calls.meters).toHaveLength(1);
    expect(s.calls.meters![0]).toMatchObject({ accounts: [{ id: "auth-0" }] });
  });
});

describe("ingestAccountStates", () => {
  it("records every account's status, including unmetered ones, and drops unknown statuses", async () => {
    const s = store();
    await ingestAccountStates({} as never, s, { workspaceId: WS, hostId: "h" }, {
      proxy: {
        accounts: [
          { id: "auth-1", provider: "claude", label: "m…@x.com", status: "error", detail: "invalid grant", ref: { authIndex: "a2" } },
          { id: "kimi", provider: "kimi", label: "k…@x.com", status: "ready" },
          { id: "odd", provider: "grok", label: "x", status: "sideways" },
        ],
      },
    } as never);
    expect(s.calls.accounts).toEqual([
      {
        workspaceId: WS,
        hostId: "h",
        accounts: [
          {
            id: "auth-1",
            provider: "claude",
            label: "m…@x.com",
            status: "error",
            detail: "invalid grant",
            ref: { authIndex: "a2" },
            state: { status: "error", disabled: false, cooldowns: {}, requiresSignIn: false, quota: {} },
          },
          { id: "kimi", provider: "kimi", label: "k…@x.com", status: "ready", state: { status: "ready", disabled: false, cooldowns: {}, requiresSignIn: false, quota: {} } },
        ],
      },
    ]);
  });

  it("stores only checked transition fields in the state and diffs states into events", async () => {
    const s = store();
    await ingestAccountStates({} as never, s, { workspaceId: WS, hostId: "h" }, {
      proxy: {
        accounts: [
          {
            id: "c",
            provider: "codex",
            label: "c…@x",
            status: "cooldown",
            cooldowns: [{ scope: "credential", retryAt: "2026-12-20T12:10:00.000Z", httpStatus: 429, backoffLevel: 1, secret: "x" }, { scope: "model" }],
            token: { requiresSignIn: true, refreshError: { code: "invalid_grant", message: "for someone@example.com" } },
            lastRefreshAt: "2026-12-20T09:00:00.000Z",
          },
        ],
      },
    } as never);
    const recorded = (s.calls.accounts as Array<{ accounts: Array<{ state: Record<string, unknown> }> }>)[0]!.accounts[0]!.state;
    expect(recorded).toEqual({
      status: "cooldown",
      disabled: false,
      cooldowns: { "credential|": { retryAt: "2026-12-20T12:10:00.000Z", httpStatus: 429, backoffLevel: 1 } },
      lastRefreshAt: "2026-12-20T09:00:00.000Z",
      refreshError: "invalid_grant",
      requiresSignIn: true,
      quota: {},
    });
    expect(JSON.stringify(recorded)).not.toContain("example.com");
    const diff = (s.recordAccountStates as unknown as { mock: { calls: Array<[unknown, { diff: (a: unknown, b: unknown) => unknown[] }]> } }).mock.calls[0]![1].diff;
    expect(diff(recorded, recorded)).toEqual([]);
    expect(diff({ status: "ready", disabled: false, cooldowns: {}, requiresSignIn: false, lastRefreshAt: "2026-12-20T08:00:00.000Z" }, recorded).map((e) => (e as { kind: string }).kind)).toEqual([
      "cooldown_started",
      "refreshed",
      "refresh_failed",
      "sign_in_required",
    ]);
    expect(diff("garbage" as never, recorded)).toEqual([]);
  });
});

describe("ingestAccountStates for the account pushes", () => {
  it("keeps weekly meters and token timing, settles against the stored state, and returns what was recorded", async () => {
    const s = store();
    (s.recordAccountStates as unknown as { mockImplementationOnce: (fn: (db: unknown, input: { accounts: Array<{ id: string }> }) => Promise<unknown>) => void }).mockImplementationOnce(async (_db, input) => ({
      accounts: input.accounts.length,
      events: 1,
      recorded: [{ workspaceId: WS, hostId: "h", accountId: "c", authIndex: "i1", provider: "codex", kind: "quota_threshold", after: { window: "weekly", band: 80, usedPercent: 82 } }],
    }));
    const now = new Date("2026-12-21T12:00:00.000Z");
    const events = await ingestAccountStates({} as never, s, { workspaceId: WS, hostId: "h" }, {
      proxy: {
        accounts: [
          {
            id: "c",
            provider: "codex",
            label: "c…@x",
            status: "ready",
            ref: { authIndex: "i1" },
            meters: [{ window: "weekly", windowMinutes: 10_080, usedPercent: 82, observedAt: now.toISOString(), junk: "x" }],
            token: { expiresAt: "2026-12-28T12:00:00.000Z", renewalState: "awaiting_first_renewal", accessToken: "never-stored" },
          },
        ],
      },
    } as never, now);
    const call = (s.recordAccountStates as unknown as { mock: { calls: Array<[unknown, { accounts: Array<{ state: Record<string, unknown> }>; settle?: unknown }]> } }).mock.calls[0]?.[1];
    expect(typeof call?.settle).toBe("function");
    const state = call?.accounts[0]?.state;
    expect(state?.quota).toEqual({ weekly: { band: 80, usedPercent: 82 } });
    expect(state?.token).toEqual({ expiresAt: "2026-12-28T12:00:00.000Z", renewalState: "awaiting_first_renewal", armed: true, due: false, expiring: false });
    expect(JSON.stringify(state)).not.toContain("never-stored");
    expect(events).toEqual([{ kind: "quota_threshold", provider: "codex", label: "c…@x", accountId: "c", authIndex: "i1", after: { window: "weekly", band: 80, usedPercent: 82 }, detail: null }]);
  });
});

describe("ingestBudgetUsage links", () => {
  it("stores valid native → Bob session links under the workspace and drops malformed ones", async () => {
    const s = store();
    await ingestBudgetUsage({} as never, s, { workspaceId: WS, hostId: "h" }, {
      buckets: [],
      sessions: [],
      links: [{ nativeSessionId: "n-1", bobSessionId: "b-1", linkedAt: "2026-11-14T20:00:00Z", extra: "x" }, { nativeSessionId: "n-2" }],
    });
    expect(s.calls.links).toEqual([{ workspaceId: WS, links: [{ nativeSessionId: "n-1", bobSessionId: "b-1", linkedAt: "2026-11-14T20:00:00Z" }] }]);
  });
});

describe("server caller and latency", () => {
  it("keeps the server caller and a bucket's latency, and drops a malformed histogram", async () => {
    const s = store();
    const latency = { sumMs: 4_200, histogram: [0, 1, 2, 0, 0, 0, 0, 0, 0, 0] };
    await ingestBudgetUsage({} as never, s, { workspaceId: WS, hostId: "h" }, {
      buckets: [{ ...bucket, source: "server", latency }, { ...bucket, model: "m2", latency: { sumMs: 1, histogram: ["x"] } }],
    });
    expect(s.calls.buckets).toEqual([
      { workspaceId: WS, hostId: "h", buckets: [{ ...bucket, source: "server", latency }, { ...bucket, model: "m2" }] },
    ]);
  });
});

describe("ingestQuotaSamples", () => {
  const sample = { accountId: "codex-a.json", authIndex: "fedcba9876543210", provider: "codex", window: "weekly", windowMinutes: 10_080, usedPercent: 41, resetsAt: "2026-12-24T00:00:00.000Z", observedAt: "2026-12-20T10:00:00.000Z" };

  it("passes well-formed poller readings to the store and drops the rest", async () => {
    const s = store();
    const stored = await ingestQuotaSamples({} as never, s, { workspaceId: WS, hostId: "h" }, {
      samples: [sample, { ...sample, authIndex: undefined }, { ...sample, usedPercent: "41" }, { ...sample, observedAt: "later" }, { ...sample, apiKey: "sk-should-not-pass" }],
    });
    expect(stored).toBe(2);
    expect(s.calls.poller).toEqual([{ workspaceId: WS, hostId: "h", samples: [sample, sample] }]);
  });

  it("refuses oversized batches and stores nothing for an empty one", async () => {
    const s = store();
    await expect(ingestQuotaSamples({} as never, s, { workspaceId: WS, hostId: "h" }, { samples: new Array(5_001).fill(sample) })).rejects.toThrow("too many rows");
    expect(await ingestQuotaSamples({} as never, s, { workspaceId: WS, hostId: "h" }, { samples: "nope" })).toBe(0);
    expect(s.calls.poller).toEqual([]);
  });
});
