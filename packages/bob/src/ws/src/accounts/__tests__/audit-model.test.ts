import { describe, expect, it } from "vitest";

import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "../../index.js";

import { buildAuditTrail, policyRevert, type BudgetPolicyChangeWire } from "../audit-model.js";
import { event } from "./events.js";
import { iso, NOW } from "./fixtures.js";

describe("audit trail", () => {
  const policyChange: BudgetPolicyChangeWire = {
    id: 7,
    changedBy: "user-1",
    changedAt: iso(-30_000),
    note: "more headroom",
    changes: [
      { path: "reservePct", before: 15, after: 25 },
      { path: "accounts.claude-a.json", before: null, after: { enabled: false } },
    ],
  };
  const name = (accountId: string | null) => (accountId === "claude-a.json" ? "a…@example.com" : "other");

  it("merges control actions and policy changes, newest first, each with a revert", () => {
    const trail = buildAuditTrail({
      events: [
        event({ id: 3, after: { action: "credential_fields_set", ok: true, weight: 3 }, before: { weight: null }, occurredAt: iso(-10_000) }),
        event({ id: 2, after: { action: "disable", ok: true }, before: { status: "ready" }, occurredAt: iso(-120_000) }),
        event({ id: 1, kind: "cooldown_started", actor: null, after: { scope: "credential" } }),
      ],
      policyChanges: [policyChange],
      accountName: name,
      viewerId: "user-1",
      now: NOW,
    });
    expect(trail.map((e) => [e.id, e.what, e.revert?.label ?? e.noRevert])).toEqual([
      ["event-3", "Changed routing fields", "Put the fields back"],
      ["policy-7", "Changed 2 governor settings", "Revert"],
      ["event-2", "Disabled the account", "Enable again"],
    ]);
    expect(trail[0]!.revert!.action).toEqual({ kind: "fields", accountId: "claude-a.json", fields: { weight: null } });
    expect(trail[0]!.target).toBe("Claude · a…@example.com");
    expect(trail[1]!.detail).toBe("Interactive reserve: 15 → 25 · a…@example.com: defaults → off for Bob — “more headroom”");
  });

  it("reverts a routing change to the value the previous change set, or says it cannot", () => {
    const trail = buildAuditTrail({
      events: [
        event({ id: 5, accountId: null, authIndex: null, provider: "proxy", after: { action: "routing_set", ok: true, strategy: "fill-first" }, occurredAt: iso(-1_000) }),
        event({ id: 4, accountId: null, authIndex: null, provider: "proxy", after: { action: "routing_set", ok: true, strategy: "weighted-round-robin" }, occurredAt: iso(-5_000) }),
      ],
      policyChanges: [],
      accountName: name,
      now: NOW,
    });
    expect(trail[0]!.target).toBe("Proxy");
    expect(trail[0]!.revert!.action).toEqual({ kind: "routing", change: { field: "strategy", value: "weighted-round-robin" } });
    expect(trail[1]!.noRevert).toMatch(/not recorded/);
  });

  it("refused actions have nothing to revert", () => {
    const [entry] = buildAuditTrail({ events: [event({ after: { action: "enable", ok: false } })], policyChanges: [], accountName: name, now: NOW });
    expect(entry).toMatchObject({ failed: true, noRevert: "The proxy refused it; nothing changed." });
  });

  it("on an account page, keeps that account's events and overrides only", () => {
    const trail = buildAuditTrail({
      events: [event({ id: 9, accountId: "other.json", after: { action: "verify", ok: true } }), event({ id: 8, after: { action: "verify", ok: true } })],
      policyChanges: [policyChange],
      accountName: name,
      now: NOW,
      accountId: "claude-a.json",
    });
    expect(trail.map((e) => e.what)).toEqual(["a…@example.com: defaults → off for Bob", "Verified the account"]);
    const revert = trail[0]!.revert!.action;
    expect(revert.kind).toBe("policy");
    // Only the account's override goes back; the reserve change is left alone.
    const live = normalizeBudgetPolicy({ ...DEFAULT_BUDGET_POLICY, reservePct: 25, accounts: { "claude-a.json": { enabled: false } } });
    const reverted = policyRevert(live, revert as Extract<typeof revert, { kind: "policy" }>);
    expect(reverted.accounts).toEqual({});
    expect(reverted.reservePct).toBe(25);
  });
});
