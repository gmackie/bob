/**
 * The governor's per-account overrides (2026-12-20 plan, Phase 4): enabled,
 * interactive reserve, 5-hour ceiling and landing target. They have existed in
 * the policy since BOB-76; this is what edits them. "Enabled" is one switch
 * with Bob's pool (pools-model.ts switchBobAccess); the numbers are drafted
 * and saved together.
 */
import type { AccountPolicy, BudgetPolicy } from "../index.js";
import { normalizeBudgetPolicy } from "../index.js";

export interface OverrideDraft {
  enabled: boolean;
  /** null: use the policy-wide value. */
  reservePct: number | null;
  shortCeilingPct: number | null;
  landingPct: number | null;
}

export function overrideDraftFrom(overrides: AccountPolicy): OverrideDraft {
  return {
    enabled: overrides.enabled !== false,
    reservePct: overrides.reservePct ?? null,
    shortCeilingPct: overrides.shortCeilingPct ?? null,
    landingPct: overrides.landingPct ?? null,
  };
}

const OVERRIDE_RANGES: Record<"reservePct" | "shortCeilingPct" | "landingPct", [number, number, string]> = {
  reservePct: [0, 60, "Reserve"],
  shortCeilingPct: [10, 100, "5-hour ceiling"],
  landingPct: [10, 100, "Landing target"],
};

/** The policy with this account's overrides replaced by the draft, and what is wrong with the draft. */
export function applyOverrideDraft(policy: BudgetPolicy, accountId: string, draft: OverrideDraft): { policy: BudgetPolicy; errors: string[]; changed: boolean } {
  const errors: string[] = [];
  const override: AccountPolicy = {};
  if (!draft.enabled) override.enabled = false;
  for (const key of ["reservePct", "shortCeilingPct", "landingPct"] as const) {
    const value = draft[key];
    if (value === null) continue;
    const [lo, hi, label] = OVERRIDE_RANGES[key];
    if (!Number.isFinite(value) || value < lo || value > hi) errors.push(`${label} is between ${lo}% and ${hi}%.`);
    else override[key] = Math.round(value);
  }
  const accounts = { ...policy.accounts };
  if (Object.keys(override).length) accounts[accountId] = override;
  else delete accounts[accountId];
  const next = normalizeBudgetPolicy({ ...policy, accounts });
  const changed = JSON.stringify(policy.accounts[accountId] ?? {}) !== JSON.stringify(next.accounts[accountId] ?? {});
  return { policy: next, errors, changed };
}
