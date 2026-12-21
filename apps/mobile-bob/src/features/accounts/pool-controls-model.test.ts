import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "@bob/ws";
import { buildPoolGrid, isAllowed, poolsFromGrid } from "@bob/ws/accounts";
import type { PoolAccount } from "@bob/ws/accounts";
import { FP_BOB, FP_SERVER, IDX_A, IDX_B, IDX_C, poolsDoc } from "@bob/ws/accounts/testing";

import { accountDrift, accountPoolToggles, planPoolToggle } from "./pool-controls-model";

const A: PoolAccount = { authIndex: IDX_A, accountId: "claude-a.json", provider: "claude", name: "Claude A", status: "ready", weeklyUsedPct: 58 };
const B: PoolAccount = { authIndex: IDX_B, accountId: "claude-b.json", provider: "claude", name: "Claude B", status: "cooldown", weeklyUsedPct: 91 };
const C: PoolAccount = { authIndex: IDX_C, accountId: "codex-c.json", provider: "codex", name: "Codex C", status: "ready", weeklyUsedPct: null };
const ACCOUNTS = [A, B, C];
const CALLERS = { bob: [FP_BOB], server: [FP_SERVER] };
const POLICY = normalizeBudgetPolicy(DEFAULT_BUDGET_POLICY);
const offFor = (accountId: string) => normalizeBudgetPolicy({ ...POLICY, accounts: { [accountId]: { enabled: false } } });

const openGrid = () => buildPoolGrid(poolsDoc(), CALLERS);

describe("accountPoolToggles", () => {
  it("shows the three callers, with Bob's switch reading the governor", () => {
    const toggles = accountPoolToggles(openGrid(), offFor("claude-a.json"), A);
    expect(toggles.map((t) => [t.caller, t.allowed, t.readOnly])).toEqual([
      ["bob", false, false],
      ["server", true, false],
      ["everyone", true, false],
    ]);
  });

  it("explains callers that cannot be switched from here", () => {
    const shared = buildPoolGrid(poolsDoc(), { bob: [FP_BOB], server: [FP_BOB] });
    expect(accountPoolToggles(shared, POLICY, A)[1]).toMatchObject({ caller: "server", readOnly: true, note: expect.stringMatching(/same key as Bob runs/) });
    const unknown = buildPoolGrid(poolsDoc(), undefined);
    const [bob, server] = accountPoolToggles(unknown, POLICY, A);
    expect(bob?.note).toMatch(/did not report Bob's key fingerprints.*changes the governor only/);
    expect(server).toMatchObject({ readOnly: true, note: expect.stringMatching(/It follows Everyone else/) });
  });

  it("leaves only the governor half before the pools are read", () => {
    const [bob, server, everyone] = accountPoolToggles(null, POLICY, A);
    expect(bob).toMatchObject({ allowed: true, readOnly: false, note: expect.stringMatching(/changes the governor only/) });
    expect(server?.readOnly).toBe(true);
    expect(everyone?.readOnly).toBe(true);
    expect(accountPoolToggles(null, undefined, A)[0]?.readOnly).toBe(true);
  });
});

describe("planPoolToggle", () => {
  it("turns Bob off in the governor and in Bob's pool together", () => {
    const plan = planPoolToggle({ grid: openGrid(), policy: POLICY, caller: "bob", account: A, allowed: false, accounts: ACCOUNTS });
    expect(plan.noop).toBe(false);
    expect(plan.grid && isAllowed(plan.grid, "bob", A)).toBe(false);
    expect(plan.grid && isAllowed(plan.grid, "bob", B)).toBe(true);
    expect(plan.policy?.accounts["claude-a.json"]).toEqual({ enabled: false });
    expect(plan.title).toBe("Stop Bob runs using Claude A on Claude?");
    expect(plan.lines).toContain("Bob runs on Claude: 1 account, none ready now; requests fall back to any account");
    expect(plan.lines).toContain("The governor stops giving Bob's runs to this account.");
    expect(plan.warnings).toEqual(["Bob runs on Claude: 1 account, none ready now; requests fall back to any account"]);
    // The pool it writes lists only B for Claude.
    expect(plan.grid && poolsFromGrid(plan.grid).pools).toEqual([{ name: "bob-runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_B] } }]);
  });

  it("turns Bob back on in both halves", () => {
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "bob-runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_B] } }] }), CALLERS);
    const plan = planPoolToggle({ grid, policy: offFor("claude-a.json"), caller: "bob", account: A, allowed: true, accounts: ACCOUNTS });
    expect(plan.grid && isAllowed(plan.grid, "bob", A)).toBe(true);
    expect(plan.policy?.accounts["claude-a.json"]).toBeUndefined();
    expect(plan.title).toBe("Let Bob runs use Claude A on Claude?");
  });

  it("changes only the governor when Bob cannot have its own pool", () => {
    const plan = planPoolToggle({ grid: buildPoolGrid(poolsDoc(), undefined), policy: POLICY, caller: "bob", account: A, allowed: false, accounts: ACCOUNTS });
    expect(plan.grid).toBeNull();
    expect(plan.policy?.accounts["claude-a.json"]).toEqual({ enabled: false });
    expect(plan.lines).toContain("Bob cannot have its own pool yet, so only the governor changes.");
  });

  it("warns before a caller's pool for a provider is emptied", () => {
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "rest", clients: ["*"], fallback: "deny", providers: { claude: [IDX_A] } }] }), CALLERS);
    const plan = planPoolToggle({ grid, policy: POLICY, caller: "everyone", account: A, allowed: false, accounts: ACCOUNTS });
    expect(plan.policy).toBeNull();
    expect(plan.warnings).toEqual(["Everyone else on Claude: no account in the pool; requests fail (HTTP 503) until one is added"]);
  });

  it("keeps the governor in step when Bob follows the edited pool", () => {
    // Bob has no fingerprints, so it follows the "*" pool: taking A out of it takes A from Bob too.
    const grid = buildPoolGrid(poolsDoc(), undefined);
    const plan = planPoolToggle({ grid, policy: POLICY, caller: "everyone", account: A, allowed: false, accounts: ACCOUNTS });
    expect(plan.policy?.accounts["claude-a.json"]).toEqual({ enabled: false });
  });

  it("will not move Bob's access before the governor's policy has loaded", () => {
    const plan = planPoolToggle({ grid: openGrid(), policy: undefined, caller: "bob", account: A, allowed: false, accounts: ACCOUNTS });
    expect(plan.blocked).toMatch(/policy has not loaded/);
    expect(plan.grid).toBeNull();
    expect(plan.noop).toBe(true);
    // Another caller's edit is fine without the policy unless Bob follows it.
    const server = planPoolToggle({ grid: openGrid(), policy: undefined, caller: "server", account: A, allowed: false, accounts: ACCOUNTS });
    expect(server.blocked).toBeUndefined();
    expect(server.grid).not.toBeNull();
  });

  it("is a no-op when nothing would change", () => {
    const plan = planPoolToggle({ grid: openGrid(), policy: POLICY, caller: "server", account: A, allowed: true, accounts: ACCOUNTS });
    expect(plan.noop).toBe(true);
    expect(plan.lines).toEqual([]);
  });
});

describe("accountDrift", () => {
  it("finds the account where the governor and Bob's pool disagree", () => {
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "bob-runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_B] } }] }), CALLERS);
    expect(accountDrift(grid, POLICY, A)?.text).toMatch(/the governor counts it for Bob, but Bob's pool leaves it out/);
    expect(accountDrift(grid, offFor("claude-a.json"), A)).toBeNull();
    expect(accountDrift(null, POLICY, A)).toBeNull();
  });
});
