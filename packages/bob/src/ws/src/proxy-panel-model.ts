/**
 * The inference proxy, as a person reads it: one view-model for the web Nodes
 * page and the phone, so a cooldown looks the same on both and the alert
 * threshold ("no ready account for this provider") is decided once.
 *
 * Everything here is derived from the host snapshot heartbeat; no extra RPC.
 * Tones follow the agent lights: green is fine, amber is something a person
 * can act on, red is broken, grey is nothing to act on (disabled, or the host
 * has gone quiet and the snapshot cannot be trusted).
 */

import type { HostSnapshotWire, ProxyAccountWire } from "./protocol";
import { canSignInProvider, PROXY_SIGN_IN_PROVIDERS } from "./proxy-health";

export type ProxyTone = "green" | "amber" | "red" | "grey";

/** The fields of a budget ledger row (BudgetStateLedgerRow) the usage series reads. */
export interface UsageLedgerPoint {
  hour: string;
  provider: string;
  source: string;
  requests: number;
  failed: number;
}

export interface ProviderUsageSeries {
  provider: string;
  /** Requests per UTC hour, oldest first, ending with the current hour. */
  requests: number[];
  /** Bob's share of `requests`; the rest is interactive use through the proxy. */
  bob: number[];
  failed: number[];
  total: number;
}

const HOUR_MS = 3_600_000;

/**
 * Hourly request counts per provider for the last `hours` hours, from the
 * proxy's usage ledger (the same rows the budget cockpit reads). Hours with
 * nothing are zero, so every series has the same length and lines up.
 */
export function buildProviderUsageSeries(
  ledger: readonly UsageLedgerPoint[],
  now = new Date(),
  hours = 24,
): ProviderUsageSeries[] {
  const currentHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  const firstHour = currentHour - (hours - 1) * HOUR_MS;
  const byProvider = new Map<string, ProviderUsageSeries>();
  for (const row of ledger) {
    const at = Date.parse(row.hour);
    if (!Number.isFinite(at)) continue;
    const slot = Math.floor((Math.floor(at / HOUR_MS) * HOUR_MS - firstHour) / HOUR_MS);
    if (slot < 0 || slot >= hours) continue;
    let series = byProvider.get(row.provider);
    if (!series) {
      series = { provider: row.provider, requests: new Array(hours).fill(0), bob: new Array(hours).fill(0), failed: new Array(hours).fill(0), total: 0 };
      byProvider.set(row.provider, series);
    }
    const requests = Math.max(0, Number(row.requests) || 0);
    series.requests[slot]! += requests;
    if (row.source === "bob") series.bob[slot]! += requests;
    series.failed[slot]! += Math.max(0, Number(row.failed) || 0);
    series.total += requests;
  }
  return [...byProvider.values()].sort((a, b) => b.total - a.total);
}

export interface ProxyPanelAccount {
  id: string;
  provider: string;
  providerLabel: string;
  label: string;
  /** The proxy's stable account index; the account page is addressed by it. Not a secret. */
  authIndex?: string;
  status: ProxyAccountWire["status"];
  statusLabel: string;
  tone: ProxyTone;
  /** "lifts in 1h 59m" while cooling down. */
  cooldownLabel?: string;
  requestsLabel: string;
  detail?: string;
  canEnable: boolean;
  canDisable: boolean;
  canRefresh: boolean;
  /** Ask the proxy to prove the account still serves. */
  canVerify: boolean;
  /** Clear the proxy's own routing cooldown; needs the account's auth_index. */
  canResetCooldown: boolean;
  /** Delete the credential from the proxy; needs its file name. */
  canRemove: boolean;
  /** The account is in error and Bob can run the provider's sign-in again in place. */
  canSignInAgain: boolean;
}

export interface ProxyPanelProvider {
  provider: string;
  label: string;
  ready: number;
  cooling: number;
  errored: number;
  disabled: number;
  /** "1 ready · 1 cooling down" */
  summary: string;
  tone: ProxyTone;
  /** Model ids the proxy serves for this provider; empty when it did not list them. */
  models: string[];
}

export interface ProxyPanelModel {
  origin: string;
  reachable: boolean;
  statusLabel: string;
  tone: ProxyTone;
  latencyLabel: string | null;
  checkedLabel: string;
  usageLabel: string | null;
  /** "v6.7.2" — the proxy's own build. */
  versionLabel: string | null;
  /** "v6.8.0 available" when a newer release exists. */
  updateLabel: string | null;
  /** "3 in flight" when the proxy reports it. */
  inFlightLabel: string | null;
  accountsState: "listed" | "unavailable";
  accountsNote?: string;
  providers: ProxyPanelProvider[];
  accounts: ProxyPanelAccount[];
  /** Things that stop work, most severe first. Empty when all is well. */
  alerts: string[];
  /** Providers an operator can add an account for. Empty when accounts are not listed. */
  signInProviders: Array<{ provider: string; label: string }>;
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  grok: "Grok",
  kimi: "Kimi",
  gemini: "Gemini",
  "cursor-agent": "Cursor",
};

const ACCOUNT_STATUS_LABELS: Record<ProxyAccountWire["status"], string> = {
  ready: "Ready",
  cooldown: "Cooling down",
  disabled: "Disabled",
  error: "Error",
};

const ACCOUNT_TONES: Record<ProxyAccountWire["status"], ProxyTone> = {
  ready: "green",
  cooldown: "amber",
  disabled: "grey",
  error: "red",
};

/** Same threshold as the agent lights: several missed heartbeats. */
const STALE_AFTER_MS = 90_000;

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

function relative(from: number, to: number): string {
  const seconds = Math.max(0, Math.round((to - from) / 1_000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function untilLabel(from: number, until: number): string {
  const seconds = Math.max(0, Math.round((until - from) / 1_000));
  if (seconds < 60) return `lifts in ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `lifts in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes - hours * 60;
  return rest > 0 ? `lifts in ${hours}h ${rest}m` : `lifts in ${hours}h`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}`;
}

function versionParts(version: string): number[] | null {
  const match = /^v?(\d+(?:\.\d+)*)/.exec(version.trim());
  return match ? match[1]!.split(".").map(Number) : null;
}

/** True when `latest` is a strictly newer release than `current`; unknown shapes never claim an update. */
export function isNewerRelease(latest: string, current: string): boolean {
  const a = versionParts(latest);
  const b = versionParts(current);
  if (!a || !b) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

function summarizeProvider(provider: string, accounts: ProxyAccountWire[], models: string[] = []): ProxyPanelProvider {
  const ready = accounts.filter((a) => a.status === "ready").length;
  const cooling = accounts.filter((a) => a.status === "cooldown").length;
  const errored = accounts.filter((a) => a.status === "error").length;
  const disabled = accounts.filter((a) => a.status === "disabled").length;
  const parts = [
    ready ? plural(ready, "ready") : null,
    cooling ? plural(cooling, "cooling down") : null,
    errored ? plural(errored, "error") : null,
    disabled ? plural(disabled, "disabled") : null,
  ].filter((part): part is string => part !== null);
  const tone: ProxyTone = ready > 0 ? "green" : cooling > 0 || errored > 0 ? "amber" : "grey";
  return {
    provider,
    label: providerLabel(provider),
    ready,
    cooling,
    errored,
    disabled,
    summary: parts.join(" · ") || "no accounts",
    tone,
    models,
  };
}

export function buildProxyPanel(snapshot: HostSnapshotWire | null, now = new Date()): ProxyPanelModel | null {
  const proxy = snapshot?.proxy;
  if (!snapshot || !proxy) return null;

  const hostCheckedAt = Date.parse(snapshot.checkedAt);
  const stale = !Number.isFinite(hostCheckedAt) || now.getTime() - hostCheckedAt > STALE_AFTER_MS;
  const proxyCheckedAt = Date.parse(proxy.checkedAt);
  const checkedLabel = Number.isFinite(proxyCheckedAt) ? relative(proxyCheckedAt, now.getTime()) : "unknown";

  const accountsRaw = proxy.accounts ?? [];
  const accounts: ProxyPanelAccount[] = accountsRaw.map((account) => {
    const cooldownAt = account.cooldownUntil ? Date.parse(account.cooldownUntil) : Number.NaN;
    const cooldownLabel =
      account.status === "cooldown" && Number.isFinite(cooldownAt) ? untilLabel(now.getTime(), cooldownAt) : undefined;
    const detail = account.detail ?? (account.status === "cooldown" ? account.cooldownReason : undefined);
    return {
      id: account.id,
      provider: account.provider,
      providerLabel: providerLabel(account.provider),
      label: account.label,
      ...(account.ref?.authIndex ? { authIndex: account.ref.authIndex } : {}),
      status: account.status,
      statusLabel: ACCOUNT_STATUS_LABELS[account.status],
      tone: stale ? "grey" : ACCOUNT_TONES[account.status],
      ...(cooldownLabel ? { cooldownLabel } : {}),
      requestsLabel: `${account.requests24h.success} ok · ${account.requests24h.failed} failed`,
      ...(detail ? { detail } : {}),
      canEnable: account.status === "disabled",
      canDisable: account.status !== "disabled",
      canRefresh: account.status !== "disabled",
      canVerify: account.status !== "disabled",
      canResetCooldown: account.status === "cooldown" && Boolean(account.ref?.authIndex),
      canRemove: Boolean(account.ref?.name),
      canSignInAgain:
        account.status === "error" && Boolean(account.ref?.authIndex) && canSignInProvider(account.provider),
    };
  });

  const byProvider = new Map<string, ProxyAccountWire[]>();
  for (const account of accountsRaw) {
    const list = byProvider.get(account.provider) ?? [];
    list.push(account);
    byProvider.set(account.provider, list);
  }
  const providers = [...byProvider.entries()].map(([provider, list]) =>
    summarizeProvider(provider, list, proxy.models?.[provider] ?? []),
  );

  const alerts: string[] = [];
  if (!proxy.reachable) alerts.push("Inference proxy unreachable — no run can be served");
  for (const provider of providers) {
    if (provider.ready === 0) alerts.push(`${provider.label} has no ready account on the proxy`);
  }

  const statusLabel = stale ? "Stale" : proxy.reachable ? "Reachable" : "Unreachable";
  const tone: ProxyTone = stale ? "grey" : proxy.reachable ? "green" : "red";

  const usage = proxy.usage;
  const usageLabel = usage
    ? `${usage.total.success + usage.total.failed} requests in 24h · ${usage.total.failed} failed`
    : null;

  return {
    origin: proxy.origin,
    reachable: proxy.reachable,
    statusLabel,
    tone,
    latencyLabel: proxy.reachable && typeof proxy.latencyMs === "number" ? `${proxy.latencyMs} ms` : null,
    checkedLabel,
    usageLabel,
    versionLabel: proxy.version ?? null,
    updateLabel:
      proxy.version && proxy.latestVersion && isNewerRelease(proxy.latestVersion, proxy.version)
        ? `${proxy.latestVersion} available`
        : null,
    inFlightLabel: proxy.inFlight ? `${proxy.inFlight.total} in flight` : null,
    accountsState: proxy.accounts ? "listed" : "unavailable",
    ...(proxy.accounts ? {} : { accountsNote: proxy.managementError ?? "accounts not reported" }),
    providers,
    accounts,
    alerts,
    // Signing in needs the management key, which is also what lists accounts.
    signInProviders: proxy.accounts
      ? Object.keys(PROXY_SIGN_IN_PROVIDERS).map((provider) => ({ provider, label: providerLabel(provider) }))
      : [],
  };
}
