import { describe, expect, it } from "vitest";

import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy, type AccountVerdict } from "../../index.js";

import {
  buildCooldowns,
  buildGovernorView,
  buildIdentity,
  buildModels,
  buildQuotaWindows,
  buildRuns,
  buildTokenLifecycle,
  buildUsage,
  quotaPath,
  weekOverWeek,
} from "../account-page-model.js";
import { accountB, D, detail, FAKE_TOKEN, H, iso, liveAccount, NOW } from "./fixtures.js";

describe("identity", () => {
  it("shows the masked label, plan and dates, never an address", () => {
    const view = buildIdentity(detail({ account: { ...detail().account, label: "real.person@example.com" } }), liveAccount(), NOW);
    expect(view.name).toBe("r…@example.com");
    expect(view.shortIndex).toBe("#01234567");
    expect(view.facts).toEqual(expect.arrayContaining([{ label: "Plan", value: "Max 20x" }, { label: "Subscribed since", value: expect.stringContaining("2026") }]));
    expect(JSON.stringify(view)).not.toContain("real.person");
  });
});

describe("quota windows", () => {
  const history = [
    { window: "weekly", usedPercent: 40, observedAt: iso(-7 * D - H), source: "poller" as const },
    { window: "weekly", usedPercent: 10, observedAt: iso(-3 * D), source: "poller" as const },
    { window: "weekly", usedPercent: 58, observedAt: iso(-5 * 60_000), source: "poller" as const },
    { window: "kimi_daily", usedPercent: 5, observedAt: iso(-H), source: "poller" as const },
  ];

  it("lists every window, current and historical, with week-over-week", () => {
    const windows = buildQuotaWindows(detail(), history, NOW);
    expect(windows.map((w) => w.label)).toEqual(["Week", "Fable week", "5 hours", "Kimi daily"]);
    expect(windows[0]!.weekOverWeek).toEqual({ deltaPts: 18, label: "+18 pts vs this time last week" });
    expect(windows[0]!.points).toHaveLength(3);
    expect(windows[1]!.weekOverWeek).toBeNull();
    expect(windows[3]!.current).toBeNull();
  });

  it("compares with last week at the 24-hour range, while drawing only the last day", () => {
    const windows = buildQuotaWindows(detail(), history, NOW, NOW.getTime() - D);
    const weekly = windows.find((w) => w.window === "weekly");
    expect(weekly?.points.map((p) => p.pct)).toEqual([58]);
    expect(weekly?.pointsLabel).toMatch(/^1 reading since/);
    expect(weekly?.weekOverWeek).toEqual({ deltaPts: 18, label: "+18 pts vs this time last week" });
  });

  it("compares only within three hours of a week ago", () => {
    expect(weekOverWeek([{ t: NOW.getTime() - 7 * D - 5 * H, pct: 10 }], { t: NOW.getTime(), pct: 20 })).toBeNull();
    expect(weekOverWeek([{ t: NOW.getTime() - 7 * D, pct: 20 }], { t: NOW.getTime(), pct: 20 })!.label).toBe("same as this time last week");
  });

  it("draws a path inside the box", () => {
    const path = quotaPath([{ t: 0, pct: 0 }, { t: 50, pct: 50 }, { t: 100, pct: 100 }], 0, 100, 200, 40);
    expect(path).toBe("M 0.0 40.0 L 100.0 20.0 L 200.0 0.0");
  });
});

describe("usage", () => {
  it("breaks tokens down and reads failures and latency", () => {
    const usage = buildUsage(detail());
    expect(usage.byModel.map((r) => [r.label, r.sharePct])).toEqual([
      ["claude-opus-5-5", 91],
      ["claude-sonnet-5", 9],
    ]);
    expect(usage.byCaller.map((r) => r.label)).toEqual(["Bob runs", "You and everyone else"]);
    expect(usage.tokens.map((t) => [t.label, t.value])).toEqual([
      ["Input", "45k"],
      ["Output", "15k"],
      ["Cache read", "990k"],
      ["Cache write", "50k"],
      ["Reasoning", "0"],
    ]);
    expect(usage).toMatchObject({ failedRate: "0.8%", p50: "5.0s", p95: "10s", empty: false });
  });

  it("is empty with no data", () => {
    const usage = buildUsage(detail({ usageByModel: [], usageByCaller: [], failures: { requests: 0, failed: 0, rate: 0 }, latency: { p50Ms: null, p95Ms: null, meanMs: null, histogram: [] } }));
    expect(usage).toMatchObject({ empty: true, failedRate: "–", p95: "–", byModel: [] });
  });
});

describe("cooldowns and token lifecycle", () => {
  it("prefers the heartbeat's full cooldown list", () => {
    const live = liveAccount({ cooldowns: [{ scope: "model", model: "claude-opus-5-5", retryAt: iso(30 * 60_000), httpStatus: 429, backoffLevel: 2 }, { scope: "credential", retryAt: iso(-60_000) }] });
    expect(buildCooldowns(detail(), live, NOW)).toEqual([
      expect.objectContaining({ scope: "Model claude-opus-5-5", reason: "HTTP 429", backoff: "backoff level 2", liftsLabel: expect.stringContaining("in 30m") }),
    ]);
    expect(buildCooldowns(detail({ account: accountB() }), undefined, NOW)).toEqual([expect.objectContaining({ scope: "Whole account", reason: "quota · HTTP 429" })]);
  });

  it("shows the token's times and a scrubbed refresh error", () => {
    const rows = buildTokenLifecycle(detail(), liveAccount({ lastRefreshAt: iso(-2 * H), token: { expiresAt: iso(8 * H), nextRefreshAt: iso(6 * H), refreshError: { code: "invalid_grant", httpStatus: 400, message: `rejected ${FAKE_TOKEN}` } } }), NOW);
    expect(rows.map((r) => r.label)).toEqual(["Access token expires", "Next refresh", "Last refresh", "Refresh error"]);
    expect(rows.at(-1)!.value).toBe("invalid_grant · HTTP 400 · rejected [redacted]");
    expect(JSON.stringify(rows)).not.toContain(FAKE_TOKEN);
    expect(buildTokenLifecycle(detail(), undefined, NOW)).toEqual([]);
  });
});

describe("runs and models", () => {
  it("links each run it served", () => {
    const [row] = buildRuns(
      [
        { bobSessionId: "s-1", title: "Chat", runId: "r-1", runStatus: "completed", workItemId: "w", workItemTitle: "Fix the build", models: ["claude-opus-5-5"], requests: 3, failed: 0, inputTokens: 1_000, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 1_200, firstAt: iso(-H), lastAt: iso(-60_000) },
      ],
      NOW,
    );
    expect(row).toMatchObject({ title: "Fix the build", href: "/runs/r-1", tokens: "1.0k in · 200 out", requests: "3 requests" });
  });

  it("marks models the account excludes", () => {
    expect(buildModels(["claude-opus-5-5", "claude-haiku-5"], liveAccount())).toEqual([
      { id: "claude-haiku-5", excluded: true },
      { id: "claude-opus-5-5", excluded: false },
    ]);
  });
});

describe("governor view", () => {
  const verdict = (over: Partial<AccountVerdict>): AccountVerdict => ({
    accountId: "claude-a.json",
    provider: "claude",
    usedPercent: 58,
    hoursToReset: 48,
    hoursToRunEnd: 46,
    effectiveReservePct: 15,
    interactiveForecastPct: 5,
    spendablePct: 20,
    ratePctPerHour: 0.4,
    targetConcurrent: 2.4,
    activeBobRuns: 1,
    slots: 1,
    projectedLandingPct: 83,
    estimated: false,
    reasons: [],
    ...over,
  });
  const policy = normalizeBudgetPolicy({ ...DEFAULT_BUDGET_POLICY, accounts: { "claude-a.json": { reservePct: 20 } } });

  it("says why it is spending there", () => {
    const view = buildGovernorView(policy, verdict({}), "claude-a.json");
    expect(view).toMatchObject({ enabled: true, slots: 1, reservePct: 20, landingTargetPct: 98, overridden: ["reservePct"] });
    expect(view.why).toBe("Spending here: 1 more run cleared, 1 running; on course to land at 83% of a 98% target.");
  });

  it("says why it is not", () => {
    expect(buildGovernorView(policy, verdict({ slots: 0, activeBobRuns: 0, reasons: ["5h window at 92% (ceiling 80%)"] }), "claude-a.json").why).toBe("Not spending here: 5h window at 92% (ceiling 80%).");
    expect(buildGovernorView(policy, undefined, "claude-a.json").why).toMatch(/no reading/);
  });
});
