import { describe, expect, it } from "vitest";

import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "./budget-governor";
import { policyChangeAccountId, policyFieldChanges, revertPolicyFields } from "./budget-policy-audit";

describe("policyFieldChanges", () => {
  it("names only the fields a change touched, with one entry per account override", () => {
    const before = { ...DEFAULT_BUDGET_POLICY, reservePct: 15, accounts: { "claude-a.json": { reservePct: 20 } } };
    const after = { ...DEFAULT_BUDGET_POLICY, reservePct: 25, accounts: { "claude-a.json": { reservePct: 20 }, "codex-b.json": { enabled: false } } };
    expect(policyFieldChanges(before, after)).toEqual([
      { path: "reservePct", before: 15, after: 25 },
      { path: "accounts.codex-b.json", before: null, after: { enabled: false } },
    ]);
  });

  it("reads an empty first policy as the defaults, so the first write lists real changes only", () => {
    expect(policyFieldChanges({}, { reservePct: DEFAULT_BUDGET_POLICY.reservePct })).toEqual([]);
    expect(policyFieldChanges({}, { landingPct: 90 })).toEqual([{ path: "landingPct", before: 98, after: 90 }]);
  });

  it("splits account paths back to the account id", () => {
    expect(policyChangeAccountId("accounts.claude-a.json")).toBe("claude-a.json");
    expect(policyChangeAccountId("reservePct")).toBeUndefined();
  });
});

describe("revertPolicyFields", () => {
  it("puts back the touched fields only, leaving later unrelated changes alone", () => {
    const changes = policyFieldChanges(
      { ...DEFAULT_BUDGET_POLICY, reservePct: 15 },
      { ...DEFAULT_BUDGET_POLICY, reservePct: 30 },
    );
    // Since then someone also moved the landing target; reverting the reserve keeps it.
    const live = normalizeBudgetPolicy({ ...DEFAULT_BUDGET_POLICY, reservePct: 30, landingPct: 90 });
    const reverted = revertPolicyFields(live, changes);
    expect(reverted.reservePct).toBe(15);
    expect(reverted.landingPct).toBe(90);
  });

  it("removes an account override that did not exist before, and restores one that did", () => {
    const live = normalizeBudgetPolicy({ accounts: { a: { enabled: false }, b: { reservePct: 40 } } });
    const reverted = revertPolicyFields(live, [
      { path: "accounts.a", before: null, after: { enabled: false } },
      { path: "accounts.b", before: { reservePct: 10 }, after: { reservePct: 40 } },
    ]);
    expect(reverted.accounts).toEqual({ b: { reservePct: 10 } });
  });

  it("reverts only the override keys a change touched, keeping a later change to the same account", () => {
    // #1 set a's reserve; #2 later disabled a for Bob. Reverting #1 must not re-enable a.
    const first = policyFieldChanges({}, { accounts: { a: { reservePct: 20 } } });
    const live = normalizeBudgetPolicy({ accounts: { a: { reservePct: 20, enabled: false } } });
    const reverted = revertPolicyFields(live, first);
    expect(reverted.accounts).toEqual({ a: { enabled: false } });
  });
});
