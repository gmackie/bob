/**
 * The pools editor (2026-12-20 plan, Phase 4): which accounts each caller may
 * use, as an accounts × callers grid, and what saving it would do.
 *
 * Three callers (contract §1, decisions of 2026-12-20):
 * - Bob runs: the pool listing one of Bob's agent-run key fingerprints;
 * - Bob server-side: the pool listing one of the server inference keys;
 * - everyone else: the single pool with clients ["*"].
 * The runner reports Bob's fingerprints in the heartbeat (proxy.callers);
 * nothing here ever sees a key.
 *
 * The proxy picks a request's pool by its key: its own pool if one lists it,
 * else the "*" pool, else none (every account). A provider a pool does not
 * list is unrestricted; a listed provider with no usable account falls back
 * to any account (`any`, the default) or fails (`deny`). The grid shows each
 * caller's effective access, and a save writes the pools that keep it.
 *
 * "One switch, one meaning": the governor's per-account off switch and Bob's
 * pool say the same thing. The helpers at the bottom find where they disagree
 * and build the change that makes them agree, either way round.
 */
import type { BudgetPolicy, ProxyClientPool, ProxyClientPoolsWire } from "../index.js";
import { normalizeBudgetPolicy, parseClientPools, providerLabel } from "../index.js";

import { accountName, dedupeAccounts, weeklyMeter, type AccountSummaryWire, type CallerKey } from "./accounts-model.js";

export type { CallerKey };

export const POOL_CALLERS: ReadonlyArray<{ key: CallerKey; label: string; short: string }> = [
  { key: "bob", label: "Bob runs", short: "Bob" },
  { key: "server", label: "Bob server-side", short: "Server" },
  { key: "everyone", label: "Everyone else", short: "You" },
];
const CALLER_LABEL: Record<CallerKey, string> = { bob: "Bob runs", server: "Bob server-side", everyone: "Everyone else" };

export const DEFAULT_POOL_NAMES: Record<CallerKey, string> = { bob: "bob-runs", server: "bob-server", everyone: "everyone" };

export interface PoolAccount {
  authIndex: string;
  /** The runner's account id; the governor's per-account policy is keyed by it. */
  accountId?: string;
  provider: string;
  name: string;
  status: string;
  /** The weekly window's use now; null when unmetered. */
  weeklyUsedPct: number | null;
}

/** The accounts the grid lists: reported in the last day, with an account index to name them by. */
export function poolAccountsFrom(accounts: readonly AccountSummaryWire[]): PoolAccount[] {
  return dedupeAccounts(accounts)
    .filter((a) => a.authIndex && !a.stale)
    .map((a) => {
      const weekly = weeklyMeter(a.meters);
      return {
        authIndex: a.authIndex!,
        accountId: a.accountId,
        provider: a.provider,
        name: accountName(a.label, a.authIndex),
        status: a.status,
        weeklyUsedPct: weekly ? weekly.usedPercent : null,
      };
    })
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}

export interface CallerPool {
  caller: CallerKey;
  name: string;
  /** The proxy already has this pool. */
  exists: boolean;
  clients: string[];
  fallback: "any" | "deny";
  /** Listed providers only; a provider missing here is unrestricted. */
  providers: Record<string, string[]>;
  /** No own pool yet: the lists shown are the "*" pool's, which applies to this caller today. */
  inherited?: boolean;
  /** This caller cannot have its own pool, and why; it follows the "*" pool. */
  blocked?: string;
  /** Uses the same key as another caller, so it shares that caller's pool. */
  sharesWith?: CallerKey;
}

export interface PoolGrid {
  callers: Record<CallerKey, CallerPool>;
  /** Pools for other client keys, kept exactly as they are. */
  others: ProxyClientPool[];
  /** Pool names in the document's order, so a save keeps it. */
  order: string[];
  /** Things the editor should say before anyone edits. */
  notes: string[];
}

const isWildcard = (pool: ProxyClientPool) => pool.clients.length === 1 && pool.clients[0] === "*";
const cloneProviders = (providers: Record<string, string[]>) => Object.fromEntries(Object.entries(providers).map(([p, list]) => [p, [...list]]));

/** Build the grid from the proxy's pools document and Bob's fingerprints by caller. */
export function buildPoolGrid(doc: ProxyClientPoolsWire, callers: { bob: string[]; server: string[] } | undefined): PoolGrid {
  const known = new Set(doc.knownFingerprints);
  const usable = (list: readonly string[]) => (known.size > 0 ? list.filter((f) => known.has(f)) : [...list]);
  const bobKeys = new Set(callers?.bob ?? []);
  const serverKeys = new Set(callers?.server ?? []);
  const notes: string[] = [];

  let bob: ProxyClientPool | undefined;
  let server: ProxyClientPool | undefined;
  let everyone: ProxyClientPool | undefined;
  let serverShares = false;
  const others: ProxyClientPool[] = [];
  for (const pool of doc.pools) {
    if (isWildcard(pool) && !everyone) everyone = pool;
    else if (!bob && pool.clients.some((c) => bobKeys.has(c))) {
      bob = pool;
      if (pool.clients.some((c) => serverKeys.has(c))) serverShares = true;
    } else if (!server && pool.clients.some((c) => serverKeys.has(c))) server = pool;
    else others.push(pool);
  }
  const bobFps = usable(callers?.bob ?? []);
  const serverFps = usable(callers?.server ?? []).filter((f) => !bobKeys.has(f));
  if (!server && !serverShares && (callers?.server.length ?? 0) > 0 && serverFps.length === 0 && (callers?.server ?? []).every((f) => bobKeys.has(f))) serverShares = true;
  if (serverShares) notes.push("Bob's server-side inference uses the same key as Bob's runs, so the two share one pool.");

  const names = new Set(doc.pools.map((p) => p.name));
  const freshName = (caller: CallerKey) => {
    let name = DEFAULT_POOL_NAMES[caller];
    for (let i = 2; names.has(name); i += 1) name = `${DEFAULT_POOL_NAMES[caller]}-${i}`;
    names.add(name);
    return name;
  };
  const everyoneProviders = everyone ? cloneProviders(everyone.providers) : {};

  const own = (caller: "bob" | "server", pool: ProxyClientPool | undefined, fps: string[]): CallerPool => {
    if (pool) return { caller, name: pool.name, exists: true, clients: [...pool.clients], fallback: pool.fallback, providers: cloneProviders(pool.providers) };
    const blocked =
      !callers
        ? "The runner did not report Bob's key fingerprints, so Bob cannot tell which pool is its own."
        : fps.length === 0
          ? `${CALLER_LABEL[caller]}'s key is not among the proxy's client keys.`
          : undefined;
    return {
      caller,
      name: freshName(caller),
      exists: false,
      clients: fps,
      fallback: everyone?.fallback ?? "any",
      providers: cloneProviders(everyoneProviders),
      ...(everyone ? { inherited: true } : {}),
      ...(blocked ? { blocked } : {}),
    };
  };

  const bobPool = own("bob", bob, bobFps);
  const serverPool: CallerPool = serverShares
    ? { caller: "server", name: bobPool.name, exists: bobPool.exists, clients: [], fallback: bobPool.fallback, providers: {}, sharesWith: "bob" }
    : own("server", server, serverFps);
  const everyonePool: CallerPool = everyone
    ? { caller: "everyone", name: everyone.name, exists: true, clients: ["*"], fallback: everyone.fallback, providers: cloneProviders(everyone.providers) }
    : { caller: "everyone", name: freshName("everyone"), exists: false, clients: ["*"], fallback: "any", providers: {} };

  for (const pool of [bobPool, serverPool]) if (pool.blocked) notes.push(pool.blocked);
  return { callers: { bob: bobPool, server: serverPool, everyone: everyonePool }, others, order: doc.pools.map((p) => p.name), notes };
}

/** The column a caller's access is read from: its own, Bob's when it shares Bob's key, "*" when it cannot have one. */
function sourceOf(grid: PoolGrid, caller: CallerKey): CallerPool {
  const pool = grid.callers[caller];
  if (pool.sharesWith) return grid.callers[pool.sharesWith];
  if (pool.blocked) return grid.callers.everyone;
  return pool;
}

export function isReadOnly(grid: PoolGrid, caller: CallerKey): boolean {
  const pool = grid.callers[caller];
  return Boolean(pool.blocked || pool.sharesWith);
}

/** Whether a caller may use an account under the grid. */
export function isAllowed(grid: PoolGrid, caller: CallerKey, account: Pick<PoolAccount, "authIndex" | "provider">): boolean {
  const list = sourceOf(grid, caller).providers[account.provider];
  return list === undefined || list.includes(account.authIndex);
}

/** Whether the caller's access to this provider is limited at all. */
export function isRestricted(grid: PoolGrid, caller: CallerKey, provider: string): boolean {
  return sourceOf(grid, caller).providers[provider] !== undefined;
}

/** The callers that may use an account, for the cards' chips. */
export function allowedCallers(grid: PoolGrid, account: Pick<PoolAccount, "authIndex" | "provider">): CallerKey[] {
  return POOL_CALLERS.map((c) => c.key).filter((caller) => isAllowed(grid, caller, account));
}

function withCaller(grid: PoolGrid, caller: CallerKey, update: (pool: CallerPool) => CallerPool): PoolGrid {
  return { ...grid, callers: { ...grid.callers, [caller]: update(grid.callers[caller]) } };
}

/**
 * Let a caller use an account, or stop it. Every account of a provider ticked
 * means the provider is unrestricted for that caller (accounts added later
 * included); anything less is an explicit list.
 */
export function setAllowed(grid: PoolGrid, caller: CallerKey, account: PoolAccount, allowed: boolean, accounts: readonly PoolAccount[]): PoolGrid {
  if (isReadOnly(grid, caller)) return grid;
  if (isAllowed(grid, caller, account) === allowed) return grid;
  const ofProvider = accounts.filter((a) => a.provider === account.provider).map((a) => a.authIndex);
  return withCaller(grid, caller, (pool) => {
    const current = pool.providers[account.provider];
    let list = current === undefined ? ofProvider.filter((idx) => idx !== account.authIndex) : [...current];
    if (allowed) list = [...new Set([...list, account.authIndex])];
    else list = list.filter((idx) => idx !== account.authIndex);
    const providers = { ...pool.providers };
    if (ofProvider.every((idx) => list.includes(idx))) delete providers[account.provider];
    else providers[account.provider] = list.sort();
    const next: CallerPool = { ...pool, providers };
    delete next.inherited;
    return next;
  });
}

export function toggleAllowed(grid: PoolGrid, caller: CallerKey, account: PoolAccount, accounts: readonly PoolAccount[]): PoolGrid {
  return setAllowed(grid, caller, account, !isAllowed(grid, caller, account), accounts);
}

export function setFallback(grid: PoolGrid, caller: CallerKey, fallback: "any" | "deny"): PoolGrid {
  if (isReadOnly(grid, caller)) return grid;
  return withCaller(grid, caller, (pool) => {
    const next: CallerPool = { ...pool, fallback };
    delete next.inherited;
    return next;
  });
}

const sortedProviders = (providers: Record<string, string[]>) =>
  Object.fromEntries(Object.keys(providers).sort().map((p) => [p, [...new Set(providers[p]!)].sort()]));

/**
 * A caller with no pool of its own whose column is still the "*" pool's,
 * unedited and unchanged: the proxy already sends it through that pool, so it
 * needs none of its own. False once the owner edits the column, or the "*"
 * pool changes in the draft (the column then keeps the access shown for it).
 */
export function followsEveryone(grid: PoolGrid, caller: CallerKey): boolean {
  const pool = grid.callers[caller];
  const everyone = grid.callers.everyone;
  if (caller === "everyone" || !pool.inherited || pool.exists) return false;
  return pool.fallback === everyone.fallback && JSON.stringify(sortedProviders(pool.providers)) === JSON.stringify(sortedProviders(everyone.providers));
}

/**
 * The pools document a save writes. Pools for other keys are untouched; a
 * caller's pool is written when it lists a provider, already existed, or
 * must exist to keep that caller out of a restricted "*" pool. A caller still
 * showing the "*" pool's lists unedited (`inherited`) follows that pool
 * already, so it gets no pool of its own unless the "*" pool itself changed
 * in the draft: then its own pool keeps the access the grid shows for it.
 */
export function poolsFromGrid(grid: PoolGrid): { pools: ProxyClientPool[]; error?: string } {
  const everyoneActive = Object.keys(grid.callers.everyone.providers).length > 0;
  const written = new Map<string, ProxyClientPool>();
  for (const { key } of POOL_CALLERS) {
    const pool = grid.callers[key];
    if (pool.blocked || pool.sharesWith || pool.clients.length === 0) continue;
    if (followsEveryone(grid, key)) continue;
    const listed = Object.keys(pool.providers).length > 0;
    // An existing "*" pool that lists nothing is kept: a save never deletes a
    // pool the owner did not remove (it restricts nothing either way).
    const keep = key === "everyone" ? listed || pool.exists : listed || pool.exists || everyoneActive;
    if (!keep) continue;
    written.set(pool.name, { name: pool.name, clients: [...pool.clients], fallback: pool.fallback, providers: sortedProviders(pool.providers) });
  }
  for (const pool of grid.others) written.set(pool.name, pool);
  const ordered = [...grid.order.filter((name) => written.has(name)), ...[...written.keys()].filter((name) => !grid.order.includes(name))];
  const pools = ordered.map((name) => written.get(name)!);
  const checked = parseClientPools(pools);
  return checked.ok ? { pools: checked.value } : { pools, error: checked.error };
}

// ---------------------------------------------------------------------------
// What a grid would do, before it is saved.
// ---------------------------------------------------------------------------

export interface PoolPreviewLine {
  caller: CallerKey;
  provider: string;
  text: string;
  tone: "ok" | "warn" | "bad";
}

export function previewPools(grid: PoolGrid, accounts: readonly PoolAccount[]): PoolPreviewLine[] {
  const providers = [...new Set(accounts.map((a) => a.provider))].sort();
  const lines: PoolPreviewLine[] = [];
  for (const { key, label } of POOL_CALLERS) {
    const fallback = sourceOf(grid, key).fallback;
    for (const provider of providers) {
      const ofProvider = accounts.filter((a) => a.provider === provider);
      const allowed = ofProvider.filter((a) => isAllowed(grid, key, a));
      const prefix = `${label} on ${providerLabel(provider)}`;
      if (allowed.length === 0) {
        lines.push(
          fallback === "deny"
            ? { caller: key, provider, tone: "bad", text: `${prefix}: no account in the pool; requests fail (HTTP 503) until one is added` }
            : { caller: key, provider, tone: "warn", text: `${prefix}: no account in the pool; requests fall back to any account` },
        );
        continue;
      }
      const metered = allowed.filter((a) => a.weeklyUsedPct !== null);
      const left = metered.length ? Math.round(metered.reduce((s, a) => s + (100 - Math.min(100, Math.max(0, a.weeklyUsedPct!))), 0) / metered.length) : null;
      const count = allowed.length === ofProvider.length && !isRestricted(grid, key, provider) ? `any of ${allowed.length} account${allowed.length === 1 ? "" : "s"}` : `${allowed.length} account${allowed.length === 1 ? "" : "s"}`;
      const capacity = left === null ? "no weekly meter" : `${left}% of the week left${metered.length > 1 ? " on average" : ""}`;
      const ready = allowed.filter((a) => a.status === "ready").length;
      if (ready === 0) {
        lines.push(
          fallback === "deny"
            ? { caller: key, provider, tone: "bad", text: `${prefix}: ${count}, none ready now; requests fail until one recovers` }
            : { caller: key, provider, tone: "warn", text: `${prefix}: ${count}, none ready now; requests fall back to any account` },
        );
        continue;
      }
      lines.push({ caller: key, provider, tone: "ok", text: `${prefix}: ${count}, ${capacity}` });
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// What changed between two documents (before saving, and after a 412).
// ---------------------------------------------------------------------------

export function describePoolChanges(
  before: readonly ProxyClientPool[],
  after: readonly ProxyClientPool[],
  options: { accountName?: (authIndex: string) => string; poolLabel?: (name: string) => string } = {},
): string[] {
  const nameOf = options.accountName ?? ((idx: string) => `account ${idx.slice(0, 8)}`);
  const labelOf = options.poolLabel ?? ((name: string) => `Pool ${name}`);
  const listText = (list: string[] | undefined) => (list === undefined ? "any account" : list.length === 0 ? "no account" : list.map(nameOf).join(", "));
  const byName = (pools: readonly ProxyClientPool[]) => new Map(pools.map((p) => [p.name, p]));
  const a = byName(before);
  const b = byName(after);
  const out: string[] = [];
  for (const [name, pool] of b) {
    const old = a.get(name);
    if (!old) {
      const listed = Object.entries(pool.providers).map(([p, list]) => `${providerLabel(p)}: ${listText(list)}`);
      out.push(`${labelOf(name)} added${listed.length ? ` (${listed.join("; ")})` : ""}`);
      continue;
    }
    if (old.fallback !== pool.fallback) out.push(`${labelOf(name)}: fallback ${old.fallback} → ${pool.fallback}`);
    if (old.clients.length !== pool.clients.length) out.push(`${labelOf(name)}: ${pool.clients.length} client key${pool.clients.length === 1 ? "" : "s"} (was ${old.clients.length})`);
    for (const provider of [...new Set([...Object.keys(old.providers), ...Object.keys(pool.providers)])].sort()) {
      const was = old.providers[provider];
      const now = pool.providers[provider];
      if (JSON.stringify([...(was ?? ["\u0000"])].sort()) === JSON.stringify([...(now ?? ["\u0000"])].sort())) continue;
      out.push(`${labelOf(name)}: ${providerLabel(provider)} ${listText(now)} (was ${listText(was)})`);
    }
  }
  for (const name of a.keys()) if (!b.has(name)) out.push(`${labelOf(name)} removed`);
  return out;
}

/** "Bob runs (bob-runs)" for the pools Bob manages, "Pool <name>" for the rest. */
export function poolLabeller(grid: PoolGrid): (name: string) => string {
  const byName = new Map(POOL_CALLERS.filter((c) => !grid.callers[c.key].sharesWith).map((c) => [grid.callers[c.key].name, c.label]));
  return (name) => (byName.has(name) ? `${byName.get(name)} (${name})` : `Pool ${name}`);
}

// ---------------------------------------------------------------------------
// One switch, one meaning: the governor's off switch and Bob's pool.
// ---------------------------------------------------------------------------

export function governorEnabled(policy: BudgetPolicy, accountId: string | undefined): boolean {
  return !accountId || policy.accounts[accountId]?.enabled !== false;
}

/** The policy with one account switched on or off for Bob; an override left empty is dropped. */
export function withAccountEnabled(policy: BudgetPolicy, accountId: string, enabled: boolean): BudgetPolicy {
  const accounts = { ...policy.accounts };
  const override = { ...(accounts[accountId] ?? {}) };
  if (enabled) delete override.enabled;
  else override.enabled = false;
  if (Object.keys(override).length === 0) delete accounts[accountId];
  else accounts[accountId] = override;
  return normalizeBudgetPolicy({ ...policy, accounts });
}

export interface DriftItem {
  authIndex: string;
  accountId: string;
  name: string;
  governorOn: boolean;
  poolOn: boolean;
  text: string;
}

/** Accounts where the governor and Bob's pool disagree, e.g. after an edit in the proxy's own UI. */
export function detectDrift(policy: BudgetPolicy, grid: PoolGrid, accounts: readonly PoolAccount[]): DriftItem[] {
  return accounts.flatMap((account) => {
    if (!account.accountId) return [];
    const governorOn = governorEnabled(policy, account.accountId);
    const poolOn = isAllowed(grid, "bob", account);
    if (governorOn === poolOn) return [];
    const text = governorOn
      ? `${account.name}: the governor counts it for Bob, but Bob's pool leaves it out`
      : `${account.name}: the governor has it off for Bob, but the proxy can still send Bob's runs to it`;
    return [{ authIndex: account.authIndex, accountId: account.accountId, name: account.name, governorOn, poolOn, text }];
  });
}

/** The policy that agrees with Bob's pool. Null when it already does. */
export function governorFollowsPool(policy: BudgetPolicy, grid: PoolGrid, accounts: readonly PoolAccount[]): BudgetPolicy | null {
  let next = policy;
  for (const item of detectDrift(policy, grid, accounts)) next = withAccountEnabled(next, item.accountId, item.poolOn);
  return next === policy ? null : next;
}

/**
 * The grid that agrees with the governor. Null when it already does or Bob
 * cannot have its own pool. `only` limits the fix to those accounts (one
 * account's page realigns that account alone); `accounts` is still every pool
 * account, because a provider's list is written whole.
 */
export function poolFollowsGovernor(grid: PoolGrid, policy: BudgetPolicy, accounts: readonly PoolAccount[], only: readonly PoolAccount[] = accounts): PoolGrid | null {
  if (isReadOnly(grid, "bob")) return null;
  let next = grid;
  for (const item of detectDrift(policy, grid, only)) {
    const account = accounts.find((a) => a.authIndex === item.authIndex);
    if (account) next = setAllowed(next, "bob", account, item.governorOn, accounts);
  }
  return next === grid ? null : next;
}

/**
 * Both halves of one switch: Bob may (or may not) use this account. Returns
 * the grid and the policy to save; either is null when it needs no change.
 */
export function switchBobAccess(
  grid: PoolGrid,
  policy: BudgetPolicy,
  account: PoolAccount,
  allowed: boolean,
  accounts: readonly PoolAccount[],
): { grid: PoolGrid | null; policy: BudgetPolicy | null } {
  const nextGrid = isReadOnly(grid, "bob") ? grid : setAllowed(grid, "bob", account, allowed, accounts);
  const nextPolicy = account.accountId && governorEnabled(policy, account.accountId) !== allowed ? withAccountEnabled(policy, account.accountId, allowed) : policy;
  return { grid: nextGrid === grid ? null : nextGrid, policy: nextPolicy === policy ? null : nextPolicy };
}

/**
 * After a grid edit, the policy that keeps the governor in step with Bob's
 * column (for the accounts whose Bob cell changed). Null when nothing moves.
 */
export function governorForGrid(policy: BudgetPolicy, before: PoolGrid, after: PoolGrid, accounts: readonly PoolAccount[]): BudgetPolicy | null {
  let next = policy;
  for (const account of accounts) {
    if (!account.accountId) continue;
    const was = isAllowed(before, "bob", account);
    const now = isAllowed(after, "bob", account);
    if (was !== now && governorEnabled(next, account.accountId) !== now) next = withAccountEnabled(next, account.accountId, now);
  }
  return next === policy ? null : next;
}
