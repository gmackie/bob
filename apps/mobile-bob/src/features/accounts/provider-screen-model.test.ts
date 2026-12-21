import { describe, expect, it } from "vitest";
import { buildPoolGrid } from "@bob/ws/accounts";
import { accountB, codex, detail, FP_BOB, FP_SERVER, IDX_A, IDX_B, NOW, poolsDoc, snapshot, summary, usageRow } from "@bob/ws/accounts/testing";

import { buildProviderAccounts, providerRoute } from "./provider-screen-model";

describe("providerRoute", () => {
  it("keeps run history for agents and maps cursor to its agent id", () => {
    expect(providerRoute("claude")).toEqual({ accountsProvider: "claude", runsProvider: "claude", label: "Claude" });
    expect(providerRoute("cursor")).toEqual({ accountsProvider: "cursor-agent", runsProvider: "cursor-agent", label: "Cursor" });
    expect(providerRoute(["Codex"])).toMatchObject({ accountsProvider: "codex", runsProvider: "codex" });
  });

  it("shows accounts, and no runs, for a provider only the proxy knows", () => {
    expect(providerRoute("kimi")).toEqual({ accountsProvider: "kimi", runsProvider: null, label: "Kimi" });
  });

  it("falls back to Codex with no provider, as the screen always has", () => {
    expect(providerRoute(undefined)).toMatchObject({ accountsProvider: "codex", runsProvider: "codex" });
  });
});

describe("buildProviderAccounts", () => {
  const base = {
    accounts: [summary(), accountB(), codex()],
    provider: "claude",
    snapshot: snapshot(),
    usage: { [IDX_A]: [usageRow({ key: `${NOW.toISOString().slice(0, 13)}:00:00Z` })] },
    details: { [IDX_A]: detail(), [IDX_B]: detail({ account: accountB(), usageByCaller: [usageRow({ key: "interactive", totalTokens: 300_000 })] }) },
    range: "24h" as const,
    now: NOW,
  };

  it("builds one card per account of this provider, with the web's meters and stats", () => {
    const model = buildProviderAccounts(base);
    expect(model.cards.map((c) => c.authIndex)).toEqual([IDX_A, IDX_B]);
    expect(model.cards[0]?.href).toBe(`/providers/claude/accounts/${IDX_A}`);
    expect(model.cards[0]?.spark).toHaveLength(24);
    expect(model.cards[1]?.statusLabel).toBe("Cooling down");
    expect(model.headline).toBe("1 in flight · 1 of 2 accounts ready");
    expect(model.empty).toBe(false);
  });

  it("lists the soonest resets first and compares the accounts' weekly use", () => {
    const model = buildProviderAccounts(base);
    expect(model.upcoming[0]?.text).toMatch(/^b…@example\.com: 5 hours resets/);
    expect(model.upcoming.length).toBeGreaterThan(2);
    expect(model.compare.map((r) => r.weekUsedPct)).toEqual([58, 91]);
    expect(model.compare[0]?.sharePct).toBe(79);
  });

  it("shows caller chips only once the pools are read", () => {
    expect(buildProviderAccounts(base).cards[0]?.chips).toEqual([]);
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "bob-runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_B] } }] }), { bob: [FP_BOB], server: [FP_SERVER] });
    const chips = buildProviderAccounts({ ...base, grid }).cards[0]?.chips.map((c) => c.label);
    expect(chips).toEqual(["Server", "You"]);
  });

  it("names accounts with no weekly meter, and says when there are none at all", () => {
    const noWeek = summary({ meters: [] });
    expect(buildProviderAccounts({ ...base, accounts: [noWeek] }).unmetered).toMatch(/^a…@example\.com reports no weekly meter yet/);
    const none = buildProviderAccounts({ ...base, provider: "gemini" });
    expect(none.empty).toBe(true);
    expect(none.upcoming).toEqual([]);
  });

  it("never carries an email address", () => {
    const model = buildProviderAccounts({ ...base, accounts: [summary({ label: "alice.smith@example.com" })] });
    expect(JSON.stringify(model)).not.toContain("alice.smith@");
  });
});
