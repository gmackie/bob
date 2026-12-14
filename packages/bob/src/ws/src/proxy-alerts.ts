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
 * Derived from the same view-model the Nodes page and the phone render, so a
 * push never disagrees with what the screens show.
 */

import type { HostSnapshotWire } from "./protocol";
import { buildProxyPanel, providerLabel } from "./proxy-panel-model";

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
}

export type ProxyAlertType = "proxy_unreachable" | "provider_no_ready_accounts" | "proxy_account_needs_sign_in";

export interface ProxyAlert {
  type: ProxyAlertType;
  provider?: string;
  accountId?: string;
  title: string;
  body: string;
}

export const QUIET_PROXY_ALERT_STATE: ProxyAlertState = { unreachable: false, providersWithoutReadyAccount: [] };

export function deriveProxyAlertState(
  snapshot: HostSnapshotWire | null,
  now = new Date(),
  previous?: ProxyAlertState,
): ProxyAlertState {
  const panel = buildProxyPanel(snapshot, now);
  // No proxy, or a stale snapshot (grey): nothing to say. An old "unreachable"
  // is not evidence of an outage now.
  if (!panel || panel.tone === "grey") return { ...QUIET_PROXY_ALERT_STATE };
  if (!panel.reachable) return { unreachable: true, providersWithoutReadyAccount: [] };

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
  return {
    unreachable: false,
    providersWithoutReadyAccount: panel.providers
      .filter((provider) => provider.ready === 0)
      .map((provider) => provider.provider)
      .sort(),
    ...(Object.keys(accountsInError).length > 0 ? { accountsInError } : {}),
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
