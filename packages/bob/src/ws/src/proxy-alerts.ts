/**
 * The proxy states worth a push, and when to send it.
 *
 * An unreachable proxy stops every run; a provider with no ready account stops
 * every run on that provider. Each is one push when it begins — not one per
 * heartbeat, and nothing on recovery, because the panel going green is the
 * message. The gateway keeps the previous state per workspace and diffs.
 *
 * A third, quieter one: an account that has needed signing in again for a
 * while. Not an outage while other accounts serve, but it will not fix itself
 * and the fix is now one tap. It waits 15 minutes so a refresh that recovers
 * on its own does not page anyone.
 *
 * A fourth (2026-12-20 plan, Phase 5): one of Bob's pools (Bob runs, Bob
 * server-side, everyone else) has no usable account for a provider, so its
 * requests fall back to any account, or fail when the pool denies. One push
 * when it begins. The first heartbeat after a gateway restart only records a
 * baseline for it, so a restart does not repeat a pool push already sent.
 *
 * Derived from the same view-model the Nodes page and the phone render, so a
 * push never disagrees with what the screens show.
 */

import type { HostSnapshotWire, ProxyPoolSummaryWire } from "./protocol";
import { normalizeProxyProvider } from "./proxy-health";
import type { ProxyClientPool } from "./proxy-manage";
import { buildProxyPanel, providerLabel } from "./proxy-panel-model";

const MAX_POOL_ACCOUNTS = 200;

/**
 * Bob's pools as the heartbeat carries them: each pool that serves one of
 * Bob's callers, by caller, with provider names in Bob's spelling. A pool
 * naming both of Bob's keys serves Bob runs. Pools for other keys are left
 * out; fingerprints never leave the runner.
 */
export function summarizeClientPools(pools: readonly ProxyClientPool[], callers: { bob: string[]; server: string[] } | undefined): ProxyPoolSummaryWire[] {
  const bob = new Set(callers?.bob ?? []);
  const server = new Set(callers?.server ?? []);
  const out: ProxyPoolSummaryWire[] = [];
  const seen = new Set<string>();
  for (const pool of pools) {
    const caller: ProxyPoolSummaryWire["caller"] | undefined =
      pool.clients.length === 1 && pool.clients[0] === "*"
        ? "everyone"
        : pool.clients.some((c) => bob.has(c))
          ? "bob"
          : pool.clients.some((c) => server.has(c))
            ? "server"
            : undefined;
    // The proxy uses the first pool that names a key; later ones never apply.
    if (!caller || seen.has(caller)) continue;
    seen.add(caller);
    const providers: Record<string, string[]> = {};
    for (const [name, list] of Object.entries(pool.providers)) {
      const provider = normalizeProxyProvider(name);
      providers[provider] = [...new Set([...(providers[provider] ?? []), ...list])].slice(0, MAX_POOL_ACCOUNTS);
    }
    out.push({ caller, fallback: pool.fallback, providers });
  }
  return out;
}

const CALLER_LABEL: Record<ProxyPoolSummaryWire["caller"], string> = { bob: "Bob runs", server: "Bob server-side", everyone: "everyone else" };

export interface PoolUnavailableState {
  caller: ProxyPoolSummaryWire["caller"];
  provider: string;
  fallback: "any" | "deny";
  /** The pool lists no account the proxy has, as opposed to every listed account being unusable. */
  empty: boolean;
}

/** How long an account must stay in error before it is worth a push. */
export const SIGN_IN_ALERT_AFTER_MS = 15 * 60_000;

export interface ProxyAlertState {
  unreachable: boolean;
  /** Bob provider ids, sorted, with no ready account on the proxy. */
  providersWithoutReadyAccount: string[];
  /**
   * Accounts in error that Bob can sign in again, with when each was first
   * seen in error. Carried across heartbeats by passing the previous state in.
   */
  accountsInError?: Record<string, { since: string; provider: string; label: string; alerted?: boolean }>;
  /** Bob's pools with no usable account, by `caller|provider`. Absent when the heartbeat carries no pools. */
  poolsWithoutUsableAccount?: Record<string, PoolUnavailableState>;
}

export type ProxyAlertType = "proxy_unreachable" | "provider_no_ready_accounts" | "proxy_account_needs_sign_in" | "proxy_pool_unavailable";

export interface ProxyAlert {
  type: ProxyAlertType;
  provider?: string;
  accountId?: string;
  title: string;
  body: string;
  /** Where a tap goes on the phone; Nodes when absent. */
  url?: string;
  /** Where a tap goes on the web; `url` when absent. */
  href?: string;
}

/** Pools with no ready account for a provider; providers with no ready account at all are left to that alert. */
function poolsWithoutUsableAccount(snapshot: HostSnapshotWire, providersWithoutReady: readonly string[]): Record<string, PoolUnavailableState> | undefined {
  const pools = snapshot.proxy?.pools;
  if (!pools) return undefined;
  const accounts = snapshot.proxy?.accounts ?? [];
  const key = (provider: string, idx: string) => `${provider}|${idx}`;
  const known = new Set(accounts.flatMap((a) => (a.ref?.authIndex ? [key(a.provider, a.ref.authIndex)] : [])));
  const ready = new Set(accounts.flatMap((a) => (a.status === "ready" && a.ref?.authIndex ? [key(a.provider, a.ref.authIndex)] : [])));
  const covered = new Set(providersWithoutReady);
  const out: Record<string, PoolUnavailableState> = {};
  for (const pool of pools) {
    for (const [provider, list] of Object.entries(pool.providers)) {
      if (covered.has(provider)) continue;
      if (list.some((idx) => ready.has(key(provider, idx)))) continue;
      out[`${pool.caller}|${provider}`] = { caller: pool.caller, provider, fallback: pool.fallback, empty: !list.some((idx) => known.has(key(provider, idx))) };
    }
  }
  return out;
}

export const QUIET_PROXY_ALERT_STATE: ProxyAlertState = { unreachable: false, providersWithoutReadyAccount: [] };

export function deriveProxyAlertState(
  snapshot: HostSnapshotWire | null,
  now = new Date(),
  previous?: ProxyAlertState,
): ProxyAlertState {
  const panel = buildProxyPanel(snapshot, now);
  // Pool state survives a heartbeat that cannot say anything about pools (no
  // proxy, stale, unreachable, or the pools read failed), so their return is
  // not a new episode.
  const keptPools = previous?.poolsWithoutUsableAccount ? { poolsWithoutUsableAccount: previous.poolsWithoutUsableAccount } : {};
  // No proxy, or a stale snapshot (grey): nothing to say. An old "unreachable"
  // is not evidence of an outage now.
  if (!panel || panel.tone === "grey") return { ...QUIET_PROXY_ALERT_STATE, ...keptPools };
  if (!panel.reachable) return { unreachable: true, providersWithoutReadyAccount: [], ...keptPools };

  const accountsInError: NonNullable<ProxyAlertState["accountsInError"]> = {};
  for (const account of panel.accounts) {
    if (!account.canSignInAgain) continue;
    const before = previous?.accountsInError?.[account.id];
    accountsInError[account.id] = {
      since: before?.since ?? now.toISOString(),
      provider: account.provider,
      label: account.label,
      ...(before?.alerted ? { alerted: true } : {}),
    };
  }
  const providersWithoutReadyAccount = panel.providers
    .filter((provider) => provider.ready === 0)
    .map((provider) => provider.provider)
    .sort();
  const pools = snapshot ? poolsWithoutUsableAccount(snapshot, providersWithoutReadyAccount) : undefined;
  return {
    unreachable: false,
    providersWithoutReadyAccount,
    ...(Object.keys(accountsInError).length > 0 ? { accountsInError } : {}),
    ...(pools ? { poolsWithoutUsableAccount: pools } : keptPools),
  };
}

function overdue(entry: { since: string } | undefined, now: Date): boolean {
  if (!entry) return false;
  const since = Date.parse(entry.since);
  return Number.isFinite(since) && now.getTime() - since >= SIGN_IN_ALERT_AFTER_MS;
}

/** Alerts that begin in `next` and were not present in `previous`. */
export function diffProxyAlerts(previous: ProxyAlertState | undefined, next: ProxyAlertState, now = new Date()): ProxyAlert[] {
  const before = previous ?? QUIET_PROXY_ALERT_STATE;
  const alerts: ProxyAlert[] = [];
  if (next.unreachable && !before.unreachable) {
    alerts.push({
      type: "proxy_unreachable",
      title: "Inference proxy unreachable",
      body: "No run can be served until the proxy is back. Open Nodes to check it.",
    });
  }
  const seen = new Set(before.providersWithoutReadyAccount);
  for (const provider of next.providersWithoutReadyAccount) {
    if (seen.has(provider)) continue;
    const label = providerLabel(provider);
    alerts.push({
      type: "provider_no_ready_accounts",
      provider,
      title: `${label} has no ready account on the proxy`,
      body: `Runs on ${label} will fail until an account is enabled, refreshed, signed in again, or its cooldown lifts.`,
    });
  }
  // Once per error episode, after it has lasted the threshold. A provider
  // already reported as having no ready account does not need a second push
  // for the same fix.
  const noReady = new Set(next.providersWithoutReadyAccount);
  for (const [accountId, entry] of Object.entries(next.accountsInError ?? {})) {
    if (entry.alerted || !overdue(entry, now)) continue;
    if (noReady.has(entry.provider)) continue;
    const label = providerLabel(entry.provider);
    alerts.push({
      type: "proxy_account_needs_sign_in",
      provider: entry.provider,
      accountId,
      title: `${label} account ${entry.label} needs signing in again`,
      body: "The proxy cannot use it until it is signed in again. Open Nodes and tap Sign in again.",
    });
  }
  // Only against a known pool state: after a restart, or the first heartbeat
  // that carries pools, record a baseline instead of pushing.
  if (previous?.poolsWithoutUsableAccount) {
    const had = previous.poolsWithoutUsableAccount;
    for (const [key, pool] of Object.entries(next.poolsWithoutUsableAccount ?? {})) {
      if (had[key]) continue;
      const label = providerLabel(pool.provider);
      const why = pool.empty ? "The pool lists no account the proxy has." : `Every ${label} account in the pool is cooling down, disabled or in error.`;
      const effect =
        pool.fallback === "deny"
          ? ` Requests fail (HTTP 503) until an account in it recovers or the pool changes.`
          : ` Requests fall back to any ${label} account, so they run outside the pool.`;
      alerts.push({
        type: "proxy_pool_unavailable",
        provider: pool.provider,
        title: `No usable ${label} account for ${CALLER_LABEL[pool.caller]}`,
        body: `${why}${effect} Open Providers to change the pool.`,
        // The web's pools editor; the phone's provider screen.
        href: "/providers",
        url: `/providers/${encodeURIComponent(pool.provider)}`,
      });
    }
  }
  return alerts;
}

/**
 * The state to remember after sending `alerts`: accounts just pushed about are
 * marked, so the next heartbeat does not push them again. Accounts already
 * covered by a no-ready-account push are marked too.
 */
export function recordProxyAlerts(next: ProxyAlertState, alerts: readonly ProxyAlert[], now = new Date()): ProxyAlertState {
  if (!next.accountsInError) return next;
  const pushed = new Set(alerts.filter((a) => a.type === "proxy_account_needs_sign_in").map((a) => a.accountId));
  const noReady = new Set(next.providersWithoutReadyAccount);
  const accountsInError: NonNullable<ProxyAlertState["accountsInError"]> = {};
  for (const [accountId, entry] of Object.entries(next.accountsInError)) {
    const covered = pushed.has(accountId) || (noReady.has(entry.provider) && overdue(entry, now));
    accountsInError[accountId] = covered ? { ...entry, alerted: true } : entry;
  }
  return { ...next, accountsInError };
}
