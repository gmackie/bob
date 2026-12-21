import { describe, expect, it } from "vitest";

import { accessChips, buildAccountCards, buildProvidersIndex, buildResetTimeline, buildWeeklyComparison, providerHeadline } from "../provider-model.js";
import { accountB, codex, detail, IDX_A, IDX_B, liveAccount, NOW, snapshot, summary, usageRow } from "./fixtures.js";

describe("providers index", () => {
  it("has no rows without accounts", () => {
    expect(buildProvidersIndex([], null, NOW)).toEqual([]);
  });

  it("summarizes one row per provider: states, capacity, next reset, in flight, who uses it", () => {
    const rows = buildProvidersIndex([summary(), accountB(), codex()], snapshot(), NOW);
    expect(rows.map((r) => r.provider)).toEqual(["claude", "codex"]);
    const claude = rows[0]!;
    expect(claude).toMatchObject({ accounts: 2, ready: 1, cooling: 1, errored: 0, tone: "warn", inFlight: 1, capacityLeftPct: 26 });
    expect(claude.statusLabel).toBe("1 ready · 1 cooling down");
    expect(claude.capacityLabel).toBe("26% of the week left on average across 2");
    expect(claude.nextResetLabel).toMatch(/^Week · a…@example.com · /);
    // 1M Bob + 0.2M + 2M interactive tokens.
    expect(claude.usage).toEqual([
      { caller: "bob", label: "Bob", pct: 31 },
      { caller: "server", label: "Server", pct: 0 },
      { caller: "interactive", label: "You", pct: 69 },
    ]);
    expect(rows[1]).toMatchObject({ tone: "ok", inFlight: 0, capacityLeftPct: 80 });
    expect(rows[1]!.usageLabel).toBe("Server 100% of 50k tokens in 24h");
  });

  it("does not count stale accounts as ready", () => {
    const [row] = buildProvidersIndex([summary({ stale: true })], null, NOW);
    expect(row).toMatchObject({ ready: 0, tone: "idle", statusLabel: "nothing reported in 24h", inFlight: null });
  });
});

describe("account cards", () => {
  it("renders nothing for a provider with no accounts", () => {
    expect(buildAccountCards([codex()], "claude", { range: "24h", now: NOW })).toEqual([]);
  });

  it("builds one card from the RPC and the heartbeat", () => {
    const [card] = buildAccountCards([summary()], "claude", {
      snapshot: snapshot(),
      usage: { [IDX_A]: [usageRow({ key: `${NOW.toISOString().slice(0, 13)}:00:00Z` })] },
      allowed: () => ["bob", "server"],
      range: "24h",
      now: NOW,
    });
    expect(card).toMatchObject({ name: "a…@example.com", tone: "ready", statusLabel: "Ready", href: `/providers/claude/accounts/${IDX_A}`, inFlight: 1 });
    expect(card!.sub).toBe("Max 20x · token renews in 6h · checked 2m ago");
    expect(card!.chips.map((c) => c.label)).toEqual(["Bob", "Server"]);
    expect(card!.stats).toEqual([
      { label: "Requests", value: "100" },
      { label: "Failed", value: "1.0%" },
      { label: "p95", value: "10s" },
    ]);
    expect(card!.meters.map((m) => m.label)).toEqual(["Week", "Fable week", "5 hours"]);
  });

  it("builds many, cooling ones say why, and pools unknown means no chips", () => {
    const cards = buildAccountCards([accountB(), summary()], "claude", { range: "7d", now: NOW });
    expect(cards.map((c) => c.name)).toEqual(["a…@example.com", "b…@example.com"]);
    expect(cards[1]!.sub).toContain("cooling 12m (429)");
    expect(cards[1]!.chips).toEqual([]);
    expect(cards[1]!.stats[0]).toEqual({ label: "Requests", value: "–" });
  });

  it("names the access a pool gives", () => {
    expect(accessChips(["bob", "server", "everyone"])).toEqual([{ label: "Everyone", title: expect.any(String) }]);
    expect(accessChips([])[0]!.label).toBe("No caller");
    expect(accessChips(undefined)).toEqual([]);
  });

  it("writes the header line", () => {
    const cards = buildAccountCards([summary(), accountB()], "claude", { range: "24h", now: NOW });
    expect(providerHeadline("claude", cards, snapshot(), { strategy: "fill-first", sessionAffinity: true })).toBe("Routing: fill-first · affinity on · 1 in flight · 1 of 2 accounts ready");
  });
});

describe("reset timeline", () => {
  it("places each reset in the next seven days", () => {
    const timeline = buildResetTimeline([summary(), accountB()], "claude", NOW);
    expect(timeline.empty).toBe(false);
    expect(timeline.days.length).toBe(7);
    const a = timeline.rows.find((r) => r.name === "a…@example.com")!;
    expect(a.markers.map((m) => [m.label, Math.round(m.offsetPct)])).toEqual([
      ["5 hours", 2],
      ["Week", 29],
      ["Fable week", 29],
    ]);
    expect(timeline.rows.find((r) => r.name === "b…@example.com")!.markers.map((m) => m.label)).toEqual(["5 hours", "Week"]);
  });

  it("is empty with no accounts", () => {
    expect(buildResetTimeline([], "claude", NOW)).toMatchObject({ rows: [], empty: true });
  });
});

describe("weekly comparison", () => {
  it("puts accounts side by side with who used each", () => {
    const rows = buildWeeklyComparison([summary(), accountB()], "claude", { [IDX_A]: detail(), [IDX_B]: detail({ usageByCaller: [usageRow({ key: "interactive", totalTokens: 900_000 })] }) }, NOW);
    expect(rows.map((r) => [r.name, r.weekUsedPct, r.sharePct])).toEqual([
      ["a…@example.com", 58, 55],
      ["b…@example.com", 91, 45],
    ]);
    expect(rows[0]!.callers.map((c) => [c.label, c.pct])).toEqual([
      ["Bob", 82],
      ["Server", 0],
      ["You", 18],
    ]);
  });

  it("copes with an account that has no detail or meter", () => {
    const [row] = buildWeeklyComparison([summary({ meters: [] })], "claude", {}, NOW);
    expect(row).toMatchObject({ weekUsedPct: null, weekLabel: "no weekly meter", totalTokens: 0, sharePct: 0 });
  });
});

describe("in flight comes from the heartbeat", () => {
  it("is absent from cards when the proxy does not report it", () => {
    const [card] = buildAccountCards([summary()], "claude", { snapshot: snapshot([liveAccount({ inFlight: undefined })]), range: "24h", now: NOW });
    expect(card!.inFlight).toBeUndefined();
  });
});
