import { describe, expect, it } from "vitest";

import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "../../index.js";

import {
  allowedCallers,
  buildPoolGrid,
  describePoolChanges,
  detectDrift,
  followsEveryone,
  governorFollowsPool,
  governorForGrid,
  isAllowed,
  isReadOnly,
  poolFollowsGovernor,
  poolLabeller,
  poolsFromGrid,
  previewPools,
  setFallback,
  switchBobAccess,
  toggleAllowed,
  type PoolAccount,
} from "../pools-model.js";
import { FP_BOB, FP_OTHER, FP_SERVER, IDX_A, IDX_B, IDX_C, poolsDoc } from "./fixtures.js";

const A: PoolAccount = { authIndex: IDX_A, accountId: "claude-a.json", provider: "claude", name: "Claude A", status: "ready", weeklyUsedPct: 58 };
const B: PoolAccount = { authIndex: IDX_B, accountId: "claude-b.json", provider: "claude", name: "Claude B", status: "cooldown", weeklyUsedPct: 91 };
const C: PoolAccount = { authIndex: IDX_C, accountId: "codex-c.json", provider: "codex", name: "Codex C", status: "ready", weeklyUsedPct: null };
const ACCOUNTS = [A, B, C];
const CALLERS = { bob: [FP_BOB], server: [FP_SERVER] };

describe("reading the pools", () => {
  it("with no pools, every caller may use every account", () => {
    const grid = buildPoolGrid(poolsDoc(), CALLERS);
    for (const account of ACCOUNTS) expect(allowedCallers(grid, account)).toEqual(["bob", "server", "everyone"]);
    expect(grid.callers.bob).toMatchObject({ name: "bob-runs", exists: false, clients: [FP_BOB] });
    expect(grid.callers.everyone).toMatchObject({ name: "everyone", clients: ["*"] });
    // Nothing to write: no change from today.
    expect(poolsFromGrid(grid).pools).toEqual([]);
  });

  it("finds each caller's pool by fingerprint and keeps other keys' pools", () => {
    const other = { name: "ci", clients: [FP_OTHER], fallback: "deny" as const, providers: { claude: [IDX_B] } };
    const grid = buildPoolGrid(
      poolsDoc({
        pools: [
          other,
          { name: "runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_A] } },
          { name: "rest", clients: ["*"], fallback: "any", providers: { claude: [IDX_B] } },
        ],
      }),
      CALLERS,
    );
    expect(grid.callers.bob.name).toBe("runs");
    expect(grid.others).toEqual([other]);
    expect(isAllowed(grid, "bob", A)).toBe(true);
    expect(isAllowed(grid, "bob", B)).toBe(false);
    // Server has no pool of its own, so the "*" pool applies to it today.
    expect(grid.callers.server.inherited).toBe(true);
    expect(isAllowed(grid, "server", A)).toBe(false);
    expect(isAllowed(grid, "everyone", B)).toBe(true);
    // Codex is listed nowhere: unrestricted for all.
    expect(allowedCallers(grid, C)).toEqual(["bob", "server", "everyone"]);
  });

  it("cannot manage Bob's pool when the runner did not report fingerprints", () => {
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "rest", clients: ["*"], fallback: "any", providers: { claude: [IDX_B] } }] }), undefined);
    expect(isReadOnly(grid, "bob")).toBe(true);
    expect(grid.notes[0]).toMatch(/did not report Bob's key fingerprints/);
    // It follows the "*" pool, which is what the proxy does with it.
    expect(isAllowed(grid, "bob", A)).toBe(false);
    expect(toggleAllowed(grid, "bob", A, ACCOUNTS)).toBe(grid);
  });

  it("refuses a key the proxy does not know", () => {
    const grid = buildPoolGrid(poolsDoc({ knownFingerprints: [FP_BOB] }), CALLERS);
    expect(grid.callers.server.blocked).toMatch(/not among the proxy's client keys/);
  });

  it("lets server-side share Bob's pool when they use one key", () => {
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "bob", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_A] } }] }), { bob: [FP_BOB], server: [FP_BOB] });
    expect(grid.callers.server.sharesWith).toBe("bob");
    expect(isAllowed(grid, "server", B)).toBe(false);
    expect(poolLabeller(grid)("bob")).toBe("Bob runs (bob)");
  });
});

describe("editing", () => {
  it("unticking one account makes an explicit list; ticking all again is unrestricted", () => {
    let grid = buildPoolGrid(poolsDoc(), CALLERS);
    grid = toggleAllowed(grid, "everyone", A, ACCOUNTS);
    expect(grid.callers.everyone.providers).toEqual({ claude: [IDX_B] });
    expect(isAllowed(grid, "everyone", A)).toBe(false);
    grid = toggleAllowed(grid, "everyone", A, ACCOUNTS);
    expect(grid.callers.everyone.providers).toEqual({});
  });

  it("writes Bob's and server's pools to keep them out of a restricted * pool", () => {
    let grid = buildPoolGrid(poolsDoc(), CALLERS);
    grid = toggleAllowed(grid, "everyone", A, ACCOUNTS);
    const { pools, error } = poolsFromGrid(grid);
    expect(error).toBeUndefined();
    expect(pools).toEqual([
      { name: "bob-runs", clients: [FP_BOB], fallback: "any", providers: {} },
      { name: "bob-server", clients: [FP_SERVER], fallback: "any", providers: {} },
      { name: "everyone", clients: ["*"], fallback: "any", providers: { claude: [IDX_B] } },
    ]);
  });

  it("writes nothing new on load when Bob and server only follow a restricted * pool", () => {
    const rest = { name: "everyone", clients: ["*"], fallback: "any" as const, providers: { claude: [IDX_B] } };
    const grid = buildPoolGrid(poolsDoc({ pools: [rest] }), CALLERS);
    expect(grid.callers.bob.inherited).toBe(true);
    // Untouched, the draft is the live document: no "bob-runs added" before anyone edits.
    expect(poolsFromGrid(grid).pools).toEqual([rest]);
    expect(describePoolChanges([rest], poolsFromGrid(grid).pools)).toEqual([]);
    // Change the * pool, and Bob's and server's own pools keep the access the grid shows for them.
    expect(followsEveryone(grid, "bob")).toBe(true);
    const edited = toggleAllowed(grid, "everyone", A, ACCOUNTS);
    expect(edited.callers.everyone.providers).toEqual({});
    expect(followsEveryone(edited, "bob")).toBe(false);
    // The * pool itself stays (now listing nothing): a save never deletes a pool.
    expect(poolsFromGrid(edited).pools.map((p) => [p.name, p.providers])).toEqual([
      ["everyone", {}],
      ["bob-runs", { claude: [IDX_B] }],
      ["bob-server", { claude: [IDX_B] }],
    ]);
  });

  it("keeps an existing * pool that lists no provider instead of removing it on an unrelated save", () => {
    const bare = { name: "everyone", clients: ["*"], fallback: "deny" as const, providers: {} };
    const grid = buildPoolGrid(poolsDoc({ pools: [bare] }), CALLERS);
    expect(poolsFromGrid(grid).pools).toEqual([bare]);
    expect(describePoolChanges([bare], poolsFromGrid(grid).pools)).toEqual([]);
  });

  it("keeps the document's order and other pools when saving", () => {
    const other = { name: "ci", clients: [FP_OTHER], fallback: "deny" as const, providers: {} };
    let grid = buildPoolGrid(poolsDoc({ pools: [{ name: "runs", clients: [FP_BOB], fallback: "any", providers: {} }, other] }), CALLERS);
    grid = toggleAllowed(grid, "bob", B, ACCOUNTS);
    grid = setFallback(grid, "bob", "deny");
    expect(poolsFromGrid(grid).pools).toEqual([{ name: "runs", clients: [FP_BOB], fallback: "deny", providers: { claude: [IDX_A] } }, other]);
  });
});

describe("preview before saving", () => {
  it("says what each caller gets, e.g. one account and the week left on it", () => {
    let grid = buildPoolGrid(poolsDoc(), CALLERS);
    grid = toggleAllowed(grid, "bob", B, ACCOUNTS);
    const lines = previewPools(grid, ACCOUNTS);
    expect(lines.find((l) => l.caller === "bob" && l.provider === "claude")).toEqual({ caller: "bob", provider: "claude", tone: "ok", text: "Bob runs on Claude: 1 account, 42% of the week left" });
    expect(lines.find((l) => l.caller === "everyone" && l.provider === "claude")!.text).toBe("Everyone else on Claude: any of 2 accounts, 26% of the week left on average");
    expect(lines.find((l) => l.caller === "bob" && l.provider === "codex")!.text).toBe("Bob runs on Codex: any of 1 account, no weekly meter");
  });

  it("warns about an empty pool, with the fallback spelled out", () => {
    let grid = buildPoolGrid(poolsDoc(), CALLERS);
    grid = toggleAllowed(grid, "server", C, ACCOUNTS);
    const empty = previewPools(grid, ACCOUNTS).find((l) => l.caller === "server" && l.provider === "codex")!;
    expect(empty).toMatchObject({ tone: "warn", text: "Bob server-side on Codex: no account in the pool; requests fall back to any account" });
    grid = setFallback(grid, "server", "deny");
    expect(previewPools(grid, ACCOUNTS).find((l) => l.caller === "server" && l.provider === "codex")).toMatchObject({ tone: "bad", text: expect.stringContaining("fail (HTTP 503)") });
  });

  it("warns when every account in a pool is cooling", () => {
    let grid = buildPoolGrid(poolsDoc(), CALLERS);
    grid = toggleAllowed(grid, "bob", A, ACCOUNTS);
    expect(previewPools(grid, ACCOUNTS).find((l) => l.caller === "bob" && l.provider === "claude")).toMatchObject({ tone: "warn", text: "Bob runs on Claude: 1 account, none ready now; requests fall back to any account" });
  });

  it("defaults the fallback to any", () => {
    expect(buildPoolGrid(poolsDoc(), CALLERS).callers.bob.fallback).toBe("any");
  });
});

describe("what changed", () => {
  it("lists pool differences by caller and account name", () => {
    const before = [{ name: "bob-runs", clients: [FP_BOB], fallback: "any" as const, providers: { claude: [IDX_A] } }];
    const after = [
      { name: "bob-runs", clients: [FP_BOB], fallback: "deny" as const, providers: { claude: [IDX_A, IDX_B] } },
      { name: "everyone", clients: ["*"], fallback: "any" as const, providers: { claude: [] } },
    ];
    const names: Record<string, string> = { [IDX_A]: "Claude A", [IDX_B]: "Claude B" };
    expect(describePoolChanges(before, after, { accountName: (i) => names[i]! })).toEqual([
      "Pool bob-runs: fallback any → deny",
      "Pool bob-runs: Claude Claude A, Claude B (was Claude A)",
      "Pool everyone added (Claude: no account)",
    ]);
    expect(describePoolChanges(after, before)).toContain("Pool everyone removed");
    expect(describePoolChanges(before, before)).toEqual([]);
  });
});

describe("one switch, one meaning", () => {
  const policy = normalizeBudgetPolicy(DEFAULT_BUDGET_POLICY);

  it("finds drift after the pool was edited in the proxy's own UI", () => {
    const grid = buildPoolGrid(poolsDoc({ pools: [{ name: "runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_A] } }] }), CALLERS);
    const drift = detectDrift(policy, grid, ACCOUNTS);
    expect(drift).toEqual([expect.objectContaining({ accountId: "claude-b.json", governorOn: true, poolOn: false, text: "Claude B: the governor counts it for Bob, but Bob's pool leaves it out" })]);
    const fixed = governorFollowsPool(policy, grid, ACCOUNTS)!;
    expect(fixed.accounts["claude-b.json"]).toEqual({ enabled: false });
    expect(detectDrift(fixed, grid, ACCOUNTS)).toEqual([]);
  });

  it("finds drift when the governor is off but the proxy can still route Bob there", () => {
    const off = normalizeBudgetPolicy({ ...policy, accounts: { "claude-a.json": { enabled: false, reservePct: 20 } } });
    const grid = buildPoolGrid(poolsDoc(), CALLERS);
    expect(detectDrift(off, grid, ACCOUNTS)[0]!.text).toBe("Claude A: the governor has it off for Bob, but the proxy can still send Bob's runs to it");
    const aligned = poolFollowsGovernor(grid, off, ACCOUNTS)!;
    expect(aligned.callers.bob.providers).toEqual({ claude: [IDX_B] });
    expect(detectDrift(off, aligned, ACCOUNTS)).toEqual([]);
  });

  it("realigns one account alone when asked from that account's page", () => {
    const bothOff = normalizeBudgetPolicy({ ...policy, accounts: { "claude-a.json": { enabled: false }, "claude-b.json": { enabled: false } } });
    const grid = buildPoolGrid(poolsDoc(), CALLERS);
    expect(detectDrift(bothOff, grid, ACCOUNTS).map((d) => d.authIndex)).toEqual([IDX_A, IDX_B]);
    const onlyA = poolFollowsGovernor(grid, bothOff, ACCOUNTS, [A]);
    expect(onlyA?.callers.bob.providers).toEqual({ claude: [IDX_B] });
    // B still drifts: its page, or the pools editor, fixes it.
    expect(detectDrift(bothOff, onlyA ?? grid, ACCOUNTS).map((d) => d.authIndex)).toEqual([IDX_B]);
  });

  it("one switch changes both, and keeps other overrides", () => {
    const withReserve = normalizeBudgetPolicy({ ...policy, accounts: { "claude-a.json": { reservePct: 20 } } });
    const grid = buildPoolGrid(poolsDoc(), CALLERS);
    const off = switchBobAccess(grid, withReserve, A, false, ACCOUNTS);
    expect(off.policy!.accounts["claude-a.json"]).toEqual({ enabled: false, reservePct: 20 });
    expect(isAllowed(off.grid!, "bob", A)).toBe(false);
    const on = switchBobAccess(off.grid!, off.policy!, A, true, ACCOUNTS);
    expect(on.policy!.accounts["claude-a.json"]).toEqual({ reservePct: 20 });
    expect(isAllowed(on.grid!, "bob", A)).toBe(true);
    expect(switchBobAccess(on.grid!, on.policy!, A, true, ACCOUNTS)).toEqual({ grid: null, policy: null });
  });

  it("a grid edit in Bob's column carries over to the governor", () => {
    const before = buildPoolGrid(poolsDoc(), CALLERS);
    const after = toggleAllowed(before, "bob", B, ACCOUNTS);
    expect(governorForGrid(policy, before, after, ACCOUNTS)!.accounts).toEqual({ "claude-b.json": { enabled: false } });
    // Other columns leave the governor alone.
    expect(governorForGrid(policy, before, toggleAllowed(before, "everyone", B, ACCOUNTS), ACCOUNTS)).toBeNull();
  });
});
