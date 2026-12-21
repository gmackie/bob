import { describe, expect, it } from "vitest";

import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "../../index.js";

import { applyOverrideDraft, overrideDraftFrom } from "../governor-model.js";

describe("per-account governor overrides", () => {
  const policy = normalizeBudgetPolicy({ ...DEFAULT_BUDGET_POLICY, accounts: { "claude-a.json": { reservePct: 20 } } });

  it("edits the overrides, dropping an empty one", () => {
    const draft = overrideDraftFrom(policy.accounts["claude-a.json"]!);
    expect(draft).toEqual({ enabled: true, reservePct: 20, shortCeilingPct: null, landingPct: null });
    const off = applyOverrideDraft(policy, "claude-a.json", { ...draft, enabled: false, landingPct: 90 });
    expect(off).toMatchObject({ errors: [], changed: true });
    expect(off.policy.accounts["claude-a.json"]).toEqual({ enabled: false, reservePct: 20, landingPct: 90 });
    expect(applyOverrideDraft(policy, "claude-a.json", { enabled: true, reservePct: null, shortCeilingPct: null, landingPct: null }).policy.accounts).toEqual({});
    expect(applyOverrideDraft(policy, "claude-a.json", { ...draft, reservePct: 80 }).errors).toEqual(["Reserve is between 0% and 60%."]);
    expect(applyOverrideDraft(policy, "claude-a.json", draft).changed).toBe(false);
  });
});
