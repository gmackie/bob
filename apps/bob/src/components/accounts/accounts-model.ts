/**
 * Provider accounts, as the providers index, the provider page and the account
 * page read them (2026-12-20 plan, Phase 3). Pure: RPC answers and the host
 * snapshot go in, labels, tones and percentages come out, so the views stay
 * thin and the phone can take the same model later.
 *
 * Two sources meet here:
 * - the accounts.* RPCs (Bob's tables): meters from headers and the poller,
 *   usage by caller and model, history; what a page can show for any range;
 * - the host snapshot heartbeat: what the proxy holds right now (plan, token
 *   lifecycle, routing fields, every cooldown, in-flight requests).
 *
 * Nothing rendered from here may identify a person or carry a credential:
 * labels are masked at the source, and every free-text field passes through
 * `safeText` again before it reaches a page.
 */
import type { AccountEventWire, AccountMeterWire, AccountSummaryWire, AccountUsageWire } from "@bob/api/handlers/accounts";
import type { HostSnapshotWire, ProxyAccountWire, ProxyPlanWire } from "@bob/ws";
import { addLatencyHistograms, latencyQuantile, providerLabel } from "@bob/ws";

export type { AccountEventWire, AccountMeterWire, AccountSummaryWire, AccountUsageWire };

// ---------------------------------------------------------------------------
// Wire shapes the pages read (accounts.* answers are Record<string, unknown>).
// ---------------------------------------------------------------------------

export const ACCOUNT_RANGES = ["24h", "7d", "30d", "90d"] as const;
export type AccountRange = (typeof ACCOUNT_RANGES)[number];

export interface AccountsListWire {
  at: string;
  accounts: AccountSummaryWire[];
}

export interface AccountDetailWire {
  at: string;
  range: AccountRange;
  account: AccountSummaryWire;
  usageByModel: AccountUsageWire[];
  usageByCaller: AccountUsageWire[];
  failures: { requests: number; failed: number; rate: number };
  latency: AccountUsageWire["latency"];
  recentEvents: AccountEventWire[];
}

export interface AccountUsageListWire {
  at: string;
  range: AccountRange;
  by: "model" | "caller" | "hour" | "day";
  rows: AccountUsageWire[];
}

export interface QuotaPointWire {
  window: string;
  windowMinutes?: number;
  usedPercent: number;
  resetsAt?: string;
  observedAt: string;
  source: "header" | "poller";
}

export interface AccountRunWire {
  bobSessionId: string;
  title: string | null;
  runId: string | null;
  runStatus: string | null;
  workItemId: string | null;
  workItemTitle: string | null;
  models: string[];
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  firstAt: string;
  lastAt: string;
}

export function parseRange(value: string | null | undefined): AccountRange {
  return (ACCOUNT_RANGES as readonly string[]).includes(value ?? "") ? (value as AccountRange) : "24h";
}

/** The series step for a range: hourly up to a week, daily beyond. */
export function rangeBucket(range: AccountRange): "hour" | "day" {
  return range === "24h" || range === "7d" ? "hour" : "day";
}

export const RANGE_LABELS: Record<AccountRange, string> = { "24h": "24 hours", "7d": "7 days", "30d": "30 days", "90d": "90 days" };

// ---------------------------------------------------------------------------
// Safety: masked identities, no token-like text.
// ---------------------------------------------------------------------------

const EMAIL = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const TOKEN_LIKE: RegExp[] = [
  // Bearer and basic credentials.
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  // Prefixed keys and tokens (sk-…, sk-ant-…, rt_…, ghp_…, glpat-…).
  /\b(?:sk|rt|ghp|gho|ghs|ghu|glpat|AKIA)[-_][A-Za-z0-9_-]{16,}/g,
  // JWTs and other dotted tokens.
  /\bey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  // Long opaque strings: refresh tokens, cookies, key fingerprints. Model ids
  // are dash-separated short words and stay readable.
  /[A-Za-z0-9_+/=]{32,}/g,
  /[A-Za-z0-9_+/=-]{48,}/g,
];

/** An address shown as its first letter and domain: g…@example.com. Already-masked labels pass through. */
export function maskEmails(text: string): string {
  return text.replace(EMAIL, (match, local: string, domain: string) => (local.length <= 1 ? match : `${local[0]}…@${domain}`));
}

/** Anything that looks like a credential becomes "[redacted]". */
export function scrubSecrets(text: string): string {
  return TOKEN_LIKE.reduce((out, pattern) => out.replace(pattern, "[redacted]"), text);
}

/** Free text from the proxy or the database, safe to render: masked, scrubbed and bounded. */
export function safeText(value: unknown, max = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = scrubSecrets(maskEmails(value)).replace(/[\u0000-\u001f]+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

/** An account's display name: the runner's masked label, masked again in case an older runner sent an address. */
export function accountName(label: string | undefined | null, authIndex?: string | null): string {
  return safeText(label ?? "", 80) ?? (authIndex ? `account ${authIndex.slice(0, 8)}` : "account");
}

// ---------------------------------------------------------------------------
// Formatting.
// ---------------------------------------------------------------------------

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(1)}B`;
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(count));
}

export function formatPercent(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return "–";
  return `${value.toFixed(digits)}%`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "–";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(ms >= 10_000 ? 0 : 1)}s`;
  return `${Math.round(ms)}ms`;
}

/** "3m", "2h 5m", "4d" */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(Math.abs(ms) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes - hours * 60;
    return rest && hours < 10 ? `${hours}h ${rest}m` : `${hours}h`;
  }
  return `${Math.round(hours / 24)}d`;
}

export function formatAgo(iso: string | undefined | null, now: Date): string {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return "never";
  const ms = now.getTime() - at;
  if (ms < 45_000) return "just now";
  return `${formatSpan(ms)} ago`;
}

/** "Tue 09:00" beyond a day away, "14:20" within one; local time. */
export function formatClock(iso: string | undefined | null, now: Date): string {
  const at = iso ? new Date(iso) : undefined;
  if (!at || !Number.isFinite(at.getTime())) return "–";
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (Math.abs(at.getTime() - now.getTime()) < 20 * 3_600_000) return time;
  return `${at.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
}

export function formatDate(iso: string | undefined | null): string {
  const at = iso ? new Date(iso) : undefined;
  if (!at || !Number.isFinite(at.getTime())) return "–";
  return at.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

const capitalize = (text: string) => (text ? text[0]!.toUpperCase() + text.slice(1) : text);

// ---------------------------------------------------------------------------
// Callers: who made a request through the proxy.
// ---------------------------------------------------------------------------

/** The three callers a client pool can name (contract §1): Bob's runs, Bob's server-side inference, everyone else. */
export type CallerKey = "bob" | "server" | "everyone";

/** Ledger sources (bob, server, interactive) as people read them. */
export const CALLER_LABELS: Record<string, string> = { bob: "Bob runs", server: "Bob server-side", interactive: "You and everyone else" };
export const CALLER_SHORT: Record<string, string> = { bob: "Bob", server: "Server", interactive: "You" };
export const CALLER_ORDER = ["bob", "server", "interactive"] as const;

export function callerLabel(source: string): string {
  return CALLER_LABELS[source] ?? safeText(source, 40) ?? "unknown";
}

// ---------------------------------------------------------------------------
// Meters.
// ---------------------------------------------------------------------------

export type MeterTone = "ok" | "mid" | "hi";

export function meterTone(usedPct: number): MeterTone {
  if (usedPct >= 85) return "hi";
  if (usedPct >= 50) return "mid";
  return "ok";
}

/** A meter window as people say it: "Week", "5 hours", "Fable week". */
export function windowLabel(window: string): string {
  if (window === "weekly") return "Week";
  if (window === "5h") return "5 hours";
  const perModel = /^seven_day_(.+)$/.exec(window);
  if (perModel) return `${capitalize(perModel[1]!.replace(/_/g, " "))} week`;
  const minutes = /^(\d+)m$/.exec(window);
  if (minutes) {
    const m = Number(minutes[1]);
    if (m % 1_440 === 0) return `${m / 1_440} day${m === 1_440 ? "" : "s"}`;
    if (m % 60 === 0) return `${m / 60} hour${m === 60 ? "" : "s"}`;
    return `${m} minutes`;
  }
  return capitalize(window.replace(/[_:]+/g, " ").trim()) || window;
}

/** Weekly first, then per-model weeks, then the 5-hour window, then anything else. */
export function windowRank(window: string): number {
  if (window === "weekly") return 0;
  if (window.startsWith("seven_day")) return 1;
  if (window === "5h") return 2;
  return 3;
}

export interface MeterView {
  window: string;
  label: string;
  usedPct: number;
  tone: MeterTone;
  /** "58% · resets Tue 09:00", "100% · lifts 14:20" */
  valueLabel: string;
  /** "from headers" or "from the poller" */
  sourceLabel: string;
  observedLabel: string;
  /** Read more than six hours ago. */
  stale: boolean;
  resetsAt?: string;
}

export function buildMeter(meter: AccountMeterWire, now: Date): MeterView {
  const usedPct = Math.round(Math.min(100, Math.max(0, meter.usedPercent)));
  const reset = meter.resetsAt && Date.parse(meter.resetsAt) > now.getTime() ? meter.resetsAt : undefined;
  const verb = usedPct >= 100 ? "lifts" : "resets";
  const observed = Date.parse(meter.observedAt);
  return {
    window: meter.window,
    label: windowLabel(meter.window),
    usedPct,
    tone: meterTone(usedPct),
    valueLabel: `${usedPct}%${reset ? ` · ${verb} ${formatClock(reset, now)}` : ""}`,
    sourceLabel: meter.source === "poller" ? "from the poller" : "from headers",
    observedLabel: `read ${formatAgo(meter.observedAt, now)}`,
    stale: !Number.isFinite(observed) || now.getTime() - observed > 6 * 3_600_000,
    ...(reset ? { resetsAt: reset } : {}),
  };
}

export function buildMeters(meters: readonly AccountMeterWire[], now: Date): MeterView[] {
  return [...meters].sort((a, b) => windowRank(a.window) - windowRank(b.window) || a.window.localeCompare(b.window)).map((m) => buildMeter(m, now));
}

export function weeklyMeter(meters: readonly AccountMeterWire[]): AccountMeterWire | undefined {
  return meters.find((m) => m.window === "weekly");
}

// ---------------------------------------------------------------------------
// Status and plan.
// ---------------------------------------------------------------------------

export type AccountTone = "ready" | "cooling" | "error" | "disabled" | "stale";

export const STATUS_LABELS: Record<AccountTone, string> = {
  ready: "Ready",
  cooling: "Cooling down",
  error: "Needs attention",
  disabled: "Disabled",
  stale: "Not reported",
};

export function accountTone(status: string, stale = false): AccountTone {
  if (stale) return "stale";
  if (status === "ready") return "ready";
  if (status === "cooldown") return "cooling";
  if (status === "disabled") return "disabled";
  return "error";
}

/** "Max 20x", "Pro", "Team" from what the proxy read off the provider. */
export function planLabel(plan: ProxyPlanWire | undefined): string | undefined {
  if (!plan) return undefined;
  const tier = plan.rateLimitTier?.toLowerCase() ?? "";
  const max = /max[_\s-]?(\d+x)/.exec(tier);
  if (max) return `Max ${max[1]}`;
  if (tier.includes("pro")) return "Pro";
  const type = plan.planType ?? plan.organizationType ?? plan.accountType;
  return type ? safeText(capitalize(type.replace(/_/g, " ")), 30) : undefined;
}

/** "token renews in 6h", "token expired 2h ago", "token refresh failed". */
export function tokenLabel(live: ProxyAccountWire | undefined, now: Date): string | undefined {
  const token = live?.token;
  if (!token) return undefined;
  if (token.requiresSignIn) return "needs a fresh sign-in";
  if (token.refreshError) return "token refresh failed";
  const next = token.nextRefreshAt ? Date.parse(token.nextRefreshAt) : Number.NaN;
  if (Number.isFinite(next) && next > now.getTime()) return `token renews in ${formatSpan(next - now.getTime())}`;
  const expires = token.expiresAt ? Date.parse(token.expiresAt) : Number.NaN;
  if (Number.isFinite(expires)) {
    return expires > now.getTime() ? `token expires in ${formatSpan(expires - now.getTime())}` : `token expired ${formatSpan(now.getTime() - expires)} ago`;
  }
  return undefined;
}

/** The longest credential-wide cooldown, else the longest model one: "cooling 12m (429)". */
export function coolingLabel(summary: AccountSummaryWire, now: Date): string | undefined {
  const active = summary.cooldowns.filter((c) => Date.parse(c.retryAt) > now.getTime());
  if (active.length === 0) return undefined;
  const pick = [...active].sort((a, b) => (a.scope === "credential" ? -1 : 0) - (b.scope === "credential" ? -1 : 0) || Date.parse(b.retryAt) - Date.parse(a.retryAt))[0]!;
  const span = formatSpan(Date.parse(pick.retryAt) - now.getTime());
  const why = pick.httpStatus ? ` (${pick.httpStatus})` : "";
  const scope = pick.model ? ` on ${safeText(pick.model, 60)}` : "";
  const more = active.length > 1 ? ` +${active.length - 1} more` : "";
  return `cooling ${span}${scope}${why}${more}`;
}

// ---------------------------------------------------------------------------
// Usage over a range.
// ---------------------------------------------------------------------------

export interface UsageTotals {
  requests: number;
  failed: number;
  failedRate: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

export function sumUsage(rows: readonly AccountUsageWire[]): UsageTotals {
  const histogram: number[] = [];
  const totals = { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 };
  for (const row of rows) {
    totals.requests += row.requests;
    totals.failed += row.failed;
    totals.inputTokens += row.inputTokens;
    totals.outputTokens += row.outputTokens;
    totals.reasoningTokens += row.reasoningTokens;
    totals.cacheReadTokens += row.cacheReadTokens;
    totals.cacheCreationTokens += row.cacheCreationTokens;
    totals.totalTokens += row.totalTokens;
    addLatencyHistograms(histogram, row.latency?.histogram ?? []);
  }
  return {
    ...totals,
    failedRate: totals.requests > 0 ? totals.failed / totals.requests : 0,
    p50Ms: latencyQuantile(histogram, 0.5),
    p95Ms: latencyQuantile(histogram, 0.95),
  };
}

export interface SparkBar {
  key: string;
  heightPct: number;
  requests: number;
  failed: number;
}

/**
 * Requests per step over the range, oldest first, zero-filled so every card's
 * bars line up. Keys are the accounts.usage hour or day keys.
 */
export function buildSpark(rows: readonly AccountUsageWire[], range: AccountRange, now: Date): SparkBar[] {
  const bucket = rangeBucket(range);
  const steps = { "24h": 24, "7d": 168, "30d": 30, "90d": 90 }[range];
  const stepMs = bucket === "hour" ? 3_600_000 : 86_400_000;
  const end = Math.floor(now.getTime() / stepMs) * stepMs;
  const keyOf = (ms: number) => (bucket === "hour" ? `${new Date(ms).toISOString().slice(0, 13)}:00:00Z` : new Date(ms).toISOString().slice(0, 10));
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const raw: Array<Omit<SparkBar, "heightPct">> = [];
  for (let i = steps - 1; i >= 0; i -= 1) {
    const key = keyOf(end - i * stepMs);
    const row = byKey.get(key);
    raw.push({ key, requests: row?.requests ?? 0, failed: row?.failed ?? 0 });
  }
  // A week of hours is too many bars for a card: fold into 6-hour bars.
  const fold = range === "7d" ? 6 : range === "90d" ? 3 : 1;
  const bars: Array<Omit<SparkBar, "heightPct">> = [];
  for (let i = 0; i < raw.length; i += fold) {
    const group = raw.slice(i, i + fold);
    bars.push({ key: group[0]!.key, requests: group.reduce((s, b) => s + b.requests, 0), failed: group.reduce((s, b) => s + b.failed, 0) });
  }
  const max = Math.max(0, ...bars.map((b) => b.requests));
  return bars.map((b) => ({ ...b, heightPct: max > 0 ? Math.max(b.requests > 0 ? 4 : 0, Math.round((b.requests / max) * 100)) : 0 }));
}

// ---------------------------------------------------------------------------
// Where an account lives right now.
// ---------------------------------------------------------------------------

export function liveAccount(snapshot: HostSnapshotWire | null | undefined, authIndex: string | null | undefined): ProxyAccountWire | undefined {
  if (!authIndex) return undefined;
  return snapshot?.proxy?.accounts?.find((a) => a.ref?.authIndex === authIndex);
}

/** One summary per auth_index (the newest report wins); accounts without one keep their own row. */
export function dedupeAccounts(accounts: readonly AccountSummaryWire[]): AccountSummaryWire[] {
  const byKey = new Map<string, AccountSummaryWire>();
  for (const account of accounts) {
    const key = account.authIndex ?? `id:${account.accountId}`;
    const seen = byKey.get(key);
    if (!seen || Date.parse(account.updatedAt) > Date.parse(seen.updatedAt)) byKey.set(key, account);
  }
  return [...byKey.values()];
}

export interface HostMembership {
  role?: string | null;
  workspace?: { id: string; name?: string | null; slug?: string | null } | null;
}

export interface ProxyHostChoice {
  /** The workspace whose runner holds the proxy's management key; controls go through it. */
  workspaceId: string | null;
  workspaceName?: string;
  snapshot: HostSnapshotWire | null;
  /** The viewer owns that workspace: controls are shown. */
  isOwner: boolean;
}

/**
 * The workspace to act through: the selected one when its host reports proxy
 * accounts, else the first that does (owned ones first), else the selected
 * one if the viewer owns it, else the first they own, else the selected.
 */
export function pickProxyHost(
  memberships: readonly HostMembership[],
  snapshots: Readonly<Record<string, HostSnapshotWire | null | undefined>>,
  preferredId: string | null,
): ProxyHostChoice {
  const rows = memberships.flatMap((m) => (m.workspace ? [{ id: m.workspace.id, name: m.workspace.name ?? m.workspace.slug ?? undefined, owner: m.role === "owner" }] : []));
  const hasProxy = (id: string) => Boolean(snapshots[id]?.proxy?.accounts);
  const preferred = rows.find((r) => r.id === preferredId);
  const pick =
    (preferred && hasProxy(preferred.id) ? preferred : undefined) ??
    [...rows].sort((a, b) => Number(b.owner) - Number(a.owner)).find((r) => hasProxy(r.id)) ??
    // No snapshot shows a proxy yet: pick a workspace the viewer owns, since
    // only an owner's page subscribes and so can learn where the proxy is.
    (preferred?.owner ? preferred : undefined) ??
    rows.find((r) => r.owner) ??
    preferred ??
    rows[0];
  if (!pick) return { workspaceId: null, snapshot: null, isOwner: false };
  return { workspaceId: pick.id, ...(pick.name ? { workspaceName: pick.name } : {}), snapshot: snapshots[pick.id] ?? null, isOwner: pick.owner };
}

/** Names for audit rows: by runner account id or account index, never the raw id (it can be a file name with an address). */
export function accountNamer(accounts: readonly AccountSummaryWire[]): (accountId: string | null, authIndex: string | null) => string {
  return (accountId, authIndex) => {
    const found = accounts.find((a) => (accountId && a.accountId === accountId) || (authIndex && a.authIndex === authIndex));
    if (found) return accountName(found.label, found.authIndex);
    if (authIndex) return `account ${authIndex.slice(0, 8)}`;
    return safeText(accountId ?? "", 60) ?? "an account";
  };
}

/**
 * A stable key for an account that is safe to put in the DOM. The runner's
 * account id is often the credential file name, which can hold an address.
 */
export function accountKey(account: { authIndex: string | null; accountId: string }): string {
  return account.authIndex ?? `id-${safeText(account.accountId, 120) ?? "unknown"}`;
}

export function accountHref(provider: string, authIndex: string | null | undefined): string | undefined {
  return authIndex ? `/providers/${encodeURIComponent(provider)}/accounts/${encodeURIComponent(authIndex)}` : undefined;
}

export { providerLabel };
