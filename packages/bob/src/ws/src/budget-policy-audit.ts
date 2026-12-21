/**
 * The budget policy's audit trail as the provider pages read it: what one
 * recorded change did, field by field, and the policy that undoes it.
 *
 * Shared by the API (which sends only the fields a change touched, so a list
 * of changes stays small) and the web (which builds the revert from them), so
 * both name a change the same way. Pure.
 */
import { normalizeBudgetPolicy, type AccountPolicy, type BudgetPolicy } from "./budget-governor";

export interface PolicyFieldChange {
  /** A top-level policy key, or `accounts.<accountId>` for one account's overrides. */
  path: string;
  /** null when the field (or the account's override) was absent. */
  before: unknown;
  after: unknown;
}

const ACCOUNT_PREFIX = "accounts.";

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The fields one change touched. Both sides are normalized first, so a change
 * recorded against an older or partial policy reads the way the governor saw
 * it; an empty `before` (the very first write) reads as the defaults.
 */
export function policyFieldChanges(beforeRaw: unknown, afterRaw: unknown): PolicyFieldChange[] {
  const before = normalizeBudgetPolicy(beforeRaw) as unknown as Record<string, unknown>;
  const after = normalizeBudgetPolicy(afterRaw) as unknown as Record<string, unknown>;
  const out: PolicyFieldChange[] = [];
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    if (key === "accounts") continue;
    if (!same(before[key], after[key])) out.push({ path: key, before: before[key] ?? null, after: after[key] ?? null });
  }
  const beforeAccounts = (before.accounts ?? {}) as Record<string, AccountPolicy>;
  const afterAccounts = (after.accounts ?? {}) as Record<string, AccountPolicy>;
  const ids = [...new Set([...Object.keys(beforeAccounts), ...Object.keys(afterAccounts)])].sort();
  for (const id of ids) {
    if (!same(beforeAccounts[id], afterAccounts[id])) {
      out.push({ path: `${ACCOUNT_PREFIX}${id}`, before: beforeAccounts[id] ?? null, after: afterAccounts[id] ?? null });
    }
  }
  return out;
}

/** The account a change path names, or undefined for a policy-wide field. */
export function policyChangeAccountId(path: string): string | undefined {
  return path.startsWith(ACCOUNT_PREFIX) ? path.slice(ACCOUNT_PREFIX.length) : undefined;
}

/** The override keys one account change touched (`enabled`, `reservePct`, …). */
function touchedOverrideKeys(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !same(before[key], after[key]));
}

/**
 * The live policy with the given changes undone: each touched field goes back
 * to its value before the change, and nothing else moves, so reverting an old
 * change never undoes a later, unrelated one. That holds inside one account's
 * overrides too: only the override keys the change touched go back, so a
 * later `enabled: false` on the same account survives reverting an earlier
 * reserve change.
 */
export function revertPolicyFields(live: BudgetPolicy, changes: readonly PolicyFieldChange[]): BudgetPolicy {
  const next = { ...live, accounts: { ...live.accounts } } as BudgetPolicy & Record<string, unknown>;
  for (const change of changes) {
    const accountId = policyChangeAccountId(change.path);
    if (accountId !== undefined) {
      const before = (change.before ?? {}) as Record<string, unknown>;
      const after = (change.after ?? {}) as Record<string, unknown>;
      const override = { ...(next.accounts[accountId] ?? {}) } as Record<string, unknown>;
      for (const key of touchedOverrideKeys(before, after)) {
        if (key in before && before[key] !== undefined) override[key] = JSON.parse(JSON.stringify(before[key])) as unknown;
        else delete override[key];
      }
      if (Object.keys(override).length === 0) delete next.accounts[accountId];
      else next.accounts[accountId] = override as AccountPolicy;
      continue;
    }
    if (change.before === null || change.before === undefined) delete next[change.path];
    else next[change.path] = JSON.parse(JSON.stringify(change.before)) as unknown;
  }
  return normalizeBudgetPolicy(next);
}
