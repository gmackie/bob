import { beforeEach, describe, expect, it, vi } from "vitest";

// Provider-account RPCs are owner-only and scoped to the caller's owned
// workspaces. The store reads are mocked here; their SQL is covered by
// @bob/db's budget-accounts tests against PGlite.

const mocks = vi.hoisted(() => ({
  members: vi.fn(),
  overview: vi.fn(),
  usage: vi.fn(),
  events: vi.fn(),
  quota: vi.fn(),
  runs: vi.fn(),
}));

vi.mock("@bob/db/client", () => ({ db: { query: { workspaceMembers: { findMany: mocks.members } } } }));
vi.mock("@bob/db", async (original) => ({
  ...(await original<typeof import("@bob/db")>()),
  readAccountsOverview: mocks.overview,
  readAccountUsage: mocks.usage,
  readAccountEvents: mocks.events,
  readAccountQuotaHistory: mocks.quota,
  readAccountTopRuns: mocks.runs,
}));

const { accountsDetail, accountsEvents, accountsList, accountsQuotaHistory, accountsTopRuns, accountsUsage } = await import("../accounts.js");

const WS = "11111111-1111-4111-8111-111111111111";
const IDX = "0123456789abcdef";
const now = Date.now();
const account = {
  workspaceId: WS,
  accountId: "claude-a.json",
  hostId: "labnuc",
  authIndex: IDX,
  provider: "claude",
  label: "a…@example.com",
  status: "cooldown",
  detail: null,
  state: {
    status: "cooldown",
    disabled: false,
    cooldowns: { "model|claude-opus-5-5": { retryAt: new Date(now + 600_000).toISOString(), reason: "quota", httpStatus: 429 }, "credential|": { retryAt: new Date(now - 60_000).toISOString() } },
    requiresSignIn: false,
    refreshError: "invalid_grant",
  },
  updatedAt: new Date(now - 60_000),
};
const meter = (over: Record<string, unknown>) => ({
  accountKey: IDX,
  accountId: "claude-a.json",
  authIndex: IDX,
  windowName: "weekly",
  windowMinutes: 10_080,
  usedPercent: 40,
  resetsAt: new Date(now + 86_400_000),
  status: null,
  observedAt: new Date(now - 600_000),
  source: "header",
  ...over,
});
const usageRow = (key: string, over: Record<string, unknown> = {}) => ({
  key,
  provider: "claude",
  requests: 10,
  failed: 1,
  inputTokens: 100,
  outputTokens: 50,
  reasoningTokens: 0,
  cacheReadTokens: 1_000,
  cacheCreationTokens: 10,
  totalTokens: 1_160,
  latencyMsSum: 30_000,
  latencyHistogram: [0, 2, 6, 2],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.members.mockResolvedValue([{ workspaceId: WS }]);
  mocks.overview.mockResolvedValue({
    accounts: [account],
    meters: [meter({}), meter({ observedAt: new Date(now - 60_000), usedPercent: 42, source: "poller", accountId: IDX })],
  });
  mocks.usage.mockImplementation(async (_db: unknown, input: { by: string }) => (input.by === "caller" ? [usageRow("bob"), usageRow("server", { requests: 2, failed: 0 })] : [usageRow("claude-opus-5-5")]));
  mocks.events.mockResolvedValue([
    { id: 9, accountId: "claude-a.json", authIndex: IDX, provider: "claude", kind: "cooldown_started", actor: null, before: null, after: { scope: "model" }, detail: "quota", occurredAt: new Date(now - 30_000) },
  ]);
  mocks.quota.mockResolvedValue([{ windowName: "weekly", windowMinutes: 10_080, usedPercent: 42, resetsAt: null, observedAt: new Date(now - 60_000), source: "poller" }]);
  mocks.runs.mockResolvedValue([]);
});

describe("accounts RPCs", () => {
  it("refuse anyone who owns no workspace, before reading anything", async () => {
    mocks.members.mockResolvedValue([]);
    const ctx = { userId: "member-only" };
    for (const call of [
      () => accountsList(ctx),
      () => accountsDetail(ctx, { authIndex: IDX, range: "7d" }),
      () => accountsUsage(ctx, { range: "24h", by: "model" }),
      () => accountsEvents(ctx, {}),
      () => accountsQuotaHistory(ctx, { authIndex: IDX, range: "90d" }),
      () => accountsTopRuns(ctx, { authIndex: IDX, range: "30d" }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(mocks.overview).not.toHaveBeenCalled();
    expect(mocks.usage).not.toHaveBeenCalled();
    expect(mocks.events).not.toHaveBeenCalled();
    expect(mocks.quota).not.toHaveBeenCalled();
    expect(mocks.runs).not.toHaveBeenCalled();
  });

  it("lists accounts with the newest reading per window, live cooldowns and 24h usage by caller", async () => {
    const result = (await accountsList({ userId: "owner" })) as { accounts: Array<Record<string, unknown>> };
    expect(mocks.overview).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workspaceIds: [WS] }));
    const [summary] = result.accounts;
    expect(summary).toMatchObject({
      accountId: "claude-a.json",
      authIndex: IDX,
      status: "cooldown",
      stale: false,
      requiresSignIn: false,
      refreshError: "invalid_grant",
      cooldowns: [{ scope: "model", model: "claude-opus-5-5", reason: "quota", httpStatus: 429 }],
      meters: [{ window: "weekly", usedPercent: 42, source: "poller" }],
      usage24h: { requests: 12, failed: 1, totalTokens: 2_320, byCaller: { bob: { requests: 10 }, server: { requests: 2 } } },
    });
  });

  it("details one account with p50/p95 latency, failures and history", async () => {
    const result = (await accountsDetail({ userId: "owner" }, { authIndex: IDX, range: "7d" })) as Record<string, any>;
    expect(result.range).toBe("7d");
    expect(result.usageByModel[0]).toMatchObject({ key: "claude-opus-5-5", latency: { p50Ms: 5_000, p95Ms: 10_000, meanMs: 3_000 } });
    expect(result.failures).toEqual({ requests: 12, failed: 1, rate: 1 / 12 });
    expect(result.recentEvents[0]).toMatchObject({ id: 9, kind: "cooldown_started" });
    expect(typeof result.recentEvents[0].occurredAt).toBe("string");
  });

  it("says an unknown account is not found", async () => {
    mocks.overview.mockResolvedValue({ accounts: [], meters: [] });
    await expect(accountsDetail({ userId: "owner" }, { authIndex: "ffffffffffffffff", range: "24h" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("groups usage as asked and pages events", async () => {
    const usage = (await accountsUsage({ userId: "owner" }, { range: "30d", by: "caller", provider: "claude" })) as Record<string, any>;
    expect(mocks.usage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ by: "caller", provider: "claude", workspaceIds: [WS] }));
    expect(usage.rows.map((r: { key: string }) => r.key)).toEqual(["bob", "server"]);
    const page = (await accountsEvents({ userId: "owner" }, { authIndex: IDX, limit: 1 })) as Record<string, any>;
    expect(page.nextBeforeId).toBe(9);
  });

  it("serves 90 days of quota history hourly and runs per account", async () => {
    const history = (await accountsQuotaHistory({ userId: "owner" }, { authIndex: IDX, range: "90d" })) as Record<string, any>;
    expect(mocks.quota).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ hourly: true, authIndex: IDX }));
    expect(history).toMatchObject({ resolution: "hour", points: [{ window: "weekly", usedPercent: 42, source: "poller" }] });
    const runs = (await accountsTopRuns({ userId: "owner" }, { authIndex: IDX, range: "7d", limit: 5 })) as Record<string, any>;
    expect(runs.runs).toEqual([]);
    expect(mocks.runs).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ authIndex: IDX, limit: 5 }));
  });
});
