import type { BudgetPolicy } from "@bob/ws";
import { providerLabel } from "@bob/ws";
import {
  detectDrift,
  governorEnabled,
  governorForGrid,
  isAllowed,
  isReadOnly,
  POOL_CALLERS,
  previewPools,
  setAllowed,
  switchBobAccess,
  withAccountEnabled,
} from "@bob/ws/accounts";
import type { CallerKey, DriftItem, PoolAccount, PoolGrid, PoolPreviewLine } from "@bob/ws/accounts";

/**
 * One account's pool switches on the phone (2026-12-20 plan, Phase 5): may
 * Bob's runs, Bob's server-side inference and everyone else use it. The
 * phone edits one account at a time; the grid rules are the web pools
 * editor's (@bob/ws/accounts pools-model), and "Bob runs" is the web's one
 * switch: the governor's per-account off switch and Bob's pool move together
 * (switchBobAccess).
 */

export interface PoolToggle {
  caller: CallerKey;
  label: string;
  allowed: boolean;
  /** Cannot be switched from here; `note` says why. */
  readOnly: boolean;
  note?: string;
}

export function accountPoolToggles(grid: PoolGrid | null, policy: BudgetPolicy | undefined, account: PoolAccount): PoolToggle[] {
  return POOL_CALLERS.map(({ key, label }): PoolToggle => {
    if (key === "bob") {
      // The governor's flag is what the web's switch shows; the pool follows it.
      const allowed = policy && account.accountId ? governorEnabled(policy, account.accountId) : grid ? isAllowed(grid, "bob", account) : true;
      let note: string | undefined;
      if (!grid) note = "Bob's pool is not read yet, so this changes the governor only.";
      else if (isReadOnly(grid, "bob")) note = `${grid.callers.bob.blocked ?? "Bob cannot have its own pool yet."} This changes the governor only.`;
      const readOnly = !grid && !(policy && account.accountId);
      return { caller: key, label, allowed, readOnly, ...(readOnly ? { note: "Neither the governor nor the pools could be read." } : note ? { note } : {}) };
    }
    if (!grid) return { caller: key, label, allowed: true, readOnly: true, note: "The proxy's pools are not read yet." };
    const pool = grid.callers[key];
    const allowed = isAllowed(grid, key, account);
    if (pool.sharesWith) return { caller: key, label, allowed, readOnly: true, note: "Uses the same key as Bob runs, so it follows that switch." };
    if (pool.blocked) return { caller: key, label, allowed, readOnly: true, note: `${pool.blocked} It follows Everyone else.` };
    return { caller: key, label, allowed, readOnly: false };
  });
}

export interface PoolTogglePlan {
  caller: CallerKey;
  allowed: boolean;
  /** The grid to save; null when the pools do not change. */
  grid: PoolGrid | null;
  /** The policy to save; null when the governor does not change. */
  policy: BudgetPolicy | null;
  title: string;
  /** What the save does, as the web's preview says it. */
  lines: string[];
  /** Preview lines that warn: an empty pool, or none of its accounts ready. */
  warnings: string[];
  /** Nothing would change. */
  noop: boolean;
  /**
   * Why this cannot be saved yet: it would move Bob's access while the
   * governor's policy is not loaded, so the "one switch" could only change
   * one half. Absent when it can be saved.
   */
  blocked?: string;
}

/**
 * What flipping one caller's switch for one account would save. `accounts`
 * is every pool account: a provider's list is written whole.
 */
export function planPoolToggle(input: {
  grid: PoolGrid | null;
  policy: BudgetPolicy | undefined;
  caller: CallerKey;
  account: PoolAccount;
  allowed: boolean;
  accounts: readonly PoolAccount[];
}): PoolTogglePlan {
  const { grid, policy, caller, account, allowed, accounts } = input;
  const label = POOL_CALLERS.find((c) => c.key === caller)?.label ?? caller;
  let nextGrid: PoolGrid | null = null;
  let nextPolicy: BudgetPolicy | null = null;
  if (caller === "bob") {
    if (grid && policy) {
      const plan = switchBobAccess(grid, policy, account, allowed, accounts);
      nextGrid = plan.grid;
      nextPolicy = plan.policy;
    } else if (grid) {
      const edited = isReadOnly(grid, "bob") ? grid : setAllowed(grid, "bob", account, allowed, accounts);
      nextGrid = edited === grid ? null : edited;
    } else if (policy && account.accountId && governorEnabled(policy, account.accountId) !== allowed) {
      nextPolicy = withAccountEnabled(policy, account.accountId, allowed);
    }
  } else if (grid) {
    const edited = setAllowed(grid, caller, account, allowed, accounts);
    nextGrid = edited === grid ? null : edited;
    // An edit that moves Bob's own access (Bob follows Everyone else when it
    // cannot have its own pool) keeps the governor in step, as the web does.
    if (nextGrid && policy) nextPolicy = governorForGrid(policy, grid, nextGrid, accounts);
  }

  const lines: string[] = [];
  const warnings: string[] = [];
  if (grid && nextGrid) {
    const changed = POOL_CALLERS.map((c) => c.key).filter((c) => isAllowed(grid, c, account) !== isAllowed(nextGrid, c, account));
    const preview: PoolPreviewLine[] = previewPools(nextGrid, accounts).filter((line) => line.provider === account.provider && changed.includes(line.caller));
    for (const line of preview) {
      lines.push(line.text);
      if (line.tone !== "ok") warnings.push(line.text);
    }
  }
  if (nextPolicy) lines.push(allowed ? "The governor counts this account for Bob's runs again." : "The governor stops giving Bob's runs to this account.");
  if (caller === "bob" && !nextGrid && grid && isReadOnly(grid, "bob") && nextPolicy) lines.push("Bob cannot have its own pool yet, so only the governor changes.");
  if (caller === "bob" && !grid && nextPolicy) lines.push("Bob's pool is not read yet, so only the governor changes.");

  // Bob's access moving with no policy to move with it would leave the pool
  // and the governor disagreeing; wait for the policy instead.
  const movesBob = caller === "bob" || Boolean(grid && nextGrid && isAllowed(grid, "bob", account) !== isAllowed(nextGrid, "bob", account));
  const blocked = movesBob && !policy ? "The governor's policy has not loaded yet, so Bob's switch cannot keep the pool and the governor in step. Pull to refresh, then try again." : undefined;

  return {
    caller,
    allowed,
    grid: blocked ? null : nextGrid,
    policy: blocked ? null : nextPolicy,
    ...(blocked ? { blocked } : {}),
    title: `${allowed ? "Let" : "Stop"} ${label} ${allowed ? "use" : "using"} ${account.name} on ${providerLabel(account.provider)}?`,
    lines,
    warnings,
    noop: Boolean(blocked) || (!nextGrid && !nextPolicy),
  };
}

/** Where the governor and Bob's pool disagree about this account, e.g. after an edit in the proxy's own UI. */
export function accountDrift(grid: PoolGrid | null, policy: BudgetPolicy | undefined, account: PoolAccount): DriftItem | null {
  if (!grid || !policy) return null;
  return detectDrift(policy, grid, [account])[0] ?? null;
}
