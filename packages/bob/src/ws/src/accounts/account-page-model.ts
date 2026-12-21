/**
 * One provider account's page (2026-12-20 plan, Phase 3): identity, every
 * quota window with its history and a week-over-week comparison, usage by
 * model and caller, the token breakdown, failures and latency, cooldowns and
 * the token lifecycle, the runs it served, the models it serves, and the
 * governor's view of it. Pure; see accounts-model.ts for sources and safety.
 */
import type { AccountPolicy, AccountVerdict, BudgetPolicy, BudgetStateWire, ProxyAccountWire } from "../index.js";
import { providerLabel } from "../index.js";

import {
  accountName,
  accountTone,
  buildMeter,
  callerLabel,
  CALLER_ORDER,
  formatAgo,
  formatClock,
  formatDate,
  formatLatency,
  formatSpan,
  formatTokens,
  planLabel,
  safeText,
  STATUS_LABELS,
  sumUsage,
  windowLabel,
  windowRank,
  type AccountDetailWire,
  type AccountRunWire,
  type AccountTone,
  type AccountUsageWire,
  type MeterView,
  type QuotaPointWire,
} from "./accounts-model.js";

// ---------------------------------------------------------------------------
// Identity.
// ---------------------------------------------------------------------------

export interface IdentityView {
  name: string;
  provider: string;
  providerLabel: string;
  tone: AccountTone;
  statusLabel: string;
  /** "#0123abcd", the proxy's account index, shortened. */
  shortIndex: string | null;
  facts: Array<{ label: string; value: string }>;
}

export function buildIdentity(detail: AccountDetailWire, live: ProxyAccountWire | undefined, now: Date): IdentityView {
  const account = detail.account;
  const tone = accountTone(account.status, account.stale);
  const plan = live?.plan;
  const facts: Array<{ label: string; value: string }> = [];
  const add = (label: string, value: string | undefined | null) => {
    const text = safeText(value, 80);
    if (text) facts.push({ label, value: text });
  };
  add("Plan", planLabel(plan));
  add("Tier", plan?.rateLimitTier);
  add("Organization", plan?.organizationType);
  add("Account type", plan?.accountType);
  if (plan?.subscriptionActiveStart) add("Subscribed since", formatDate(plan.subscriptionActiveStart));
  if (plan?.subscriptionActiveUntil) add("Paid until", formatDate(plan.subscriptionActiveUntil));
  add("Host", account.hostId);
  add("Last report", formatAgo(account.updatedAt, now));
  return {
    name: accountName(account.label, account.authIndex),
    provider: account.provider,
    providerLabel: providerLabel(account.provider),
    tone,
    statusLabel: STATUS_LABELS[tone],
    shortIndex: account.authIndex ? `#${account.authIndex.slice(0, 8)}` : null,
    facts,
  };
}

// ---------------------------------------------------------------------------
// Quota windows with history.
// ---------------------------------------------------------------------------

export interface QuotaPoint {
  t: number;
  pct: number;
}

export interface QuotaWindowView {
  window: string;
  label: string;
  current: MeterView | null;
  points: QuotaPoint[];
  /** Change against the same moment a week earlier, in percentage points. */
  weekOverWeek: { deltaPts: number; label: string } | null;
  pointsLabel: string;
}

const WEEK_MS = 7 * 86_400_000;
const WOW_TOLERANCE_MS = 3 * 3_600_000;

/** The reading nearest `target` within the tolerance, or undefined. */
function nearest(points: readonly QuotaPoint[], target: number, tolerance = WOW_TOLERANCE_MS): QuotaPoint | undefined {
  let best: QuotaPoint | undefined;
  for (const point of points) {
    const gap = Math.abs(point.t - target);
    if (gap <= tolerance && (!best || gap < Math.abs(best.t - target))) best = point;
  }
  return best;
}

export function weekOverWeek(points: readonly QuotaPoint[], current: QuotaPoint | undefined): { deltaPts: number; label: string } | null {
  if (!current) return null;
  const before = nearest(points, current.t - WEEK_MS);
  if (!before) return null;
  const delta = Math.round(current.pct - before.pct);
  const label = delta === 0 ? "same as this time last week" : `${delta > 0 ? "+" : "−"}${Math.abs(delta)} pts vs this time last week`;
  return { deltaPts: delta, label };
}

/**
 * Every quota window, current and historical. `history` may reach back past
 * the range on show (the page fetches at least a week, so the 24-hour range
 * can still compare with this time last week); `from` trims the series drawn
 * and counted to the range, while the week-over-week comparison reads all of it.
 */
export function buildQuotaWindows(detail: AccountDetailWire, history: readonly QuotaPointWire[], now: Date, from = Number.NEGATIVE_INFINITY): QuotaWindowView[] {
  const windows = new Set<string>([...detail.account.meters.map((m) => m.window), ...history.map((p) => p.window)]);
  return [...windows]
    .sort((a, b) => windowRank(a) - windowRank(b) || a.localeCompare(b))
    .map((window) => {
      const meter = detail.account.meters.find((m) => m.window === window);
      const all = history
        .filter((p) => p.window === window)
        .map((p) => ({ t: Date.parse(p.observedAt), pct: Math.min(100, Math.max(0, p.usedPercent)) }))
        .filter((p) => Number.isFinite(p.t))
        .sort((a, b) => a.t - b.t);
      const points = all.filter((p) => p.t >= from);
      const latest = meter ? { t: Date.parse(meter.observedAt), pct: meter.usedPercent } : all.at(-1);
      const first = points[0];
      return {
        window,
        label: windowLabel(window),
        current: meter ? buildMeter(meter, now) : null,
        points,
        weekOverWeek: weekOverWeek(all, latest),
        pointsLabel: first ? `${points.length} reading${points.length === 1 ? "" : "s"} since ${formatDate(new Date(first.t).toISOString())}` : "no history in this range",
      };
    });
}

/** SVG path for a quota series on a `width` × `height` box spanning [from, to]. */
export function quotaPath(points: readonly QuotaPoint[], from: number, to: number, width: number, height: number): string {
  const span = Math.max(1, to - from);
  return points
    .filter((p) => p.t >= from && p.t <= to)
    .map((p, i) => `${i === 0 ? "M" : "L"} ${(((p.t - from) / span) * width).toFixed(1)} ${(height - (p.pct / 100) * height).toFixed(1)}`)
    .join(" ");
}

// ---------------------------------------------------------------------------
// Usage, tokens, failures and latency.
// ---------------------------------------------------------------------------

export interface UsageRowView {
  key: string;
  label: string;
  requests: string;
  failed: string;
  tokens: string;
  sharePct: number;
  p95: string;
}

function usageRows(rows: readonly AccountUsageWire[], label: (key: string) => string): UsageRowView[] {
  const total = rows.reduce((s, r) => s + r.totalTokens, 0);
  return [...rows]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .map((row) => ({
      key: row.key,
      label: label(row.key),
      requests: row.requests.toLocaleString("en-US"),
      failed: row.failed > 0 ? `${row.failed} (${((row.failed / Math.max(1, row.requests)) * 100).toFixed(1)}%)` : "0",
      tokens: formatTokens(row.totalTokens),
      sharePct: total > 0 ? Math.round((row.totalTokens / total) * 100) : 0,
      p95: formatLatency(row.latency?.p95Ms ?? null),
    }));
}

export interface TokenSlice {
  key: string;
  label: string;
  tokens: number;
  value: string;
  pct: number;
}

export interface UsageView {
  byModel: UsageRowView[];
  byCaller: UsageRowView[];
  tokens: TokenSlice[];
  totalTokens: string;
  requests: string;
  failedRate: string;
  failed: string;
  p50: string;
  p95: string;
  mean: string;
  empty: boolean;
}

export function buildUsage(detail: AccountDetailWire): UsageView {
  const totals = sumUsage(detail.usageByModel);
  const slices = [
    { key: "input", label: "Input", tokens: totals.inputTokens },
    { key: "output", label: "Output", tokens: totals.outputTokens },
    { key: "cacheRead", label: "Cache read", tokens: totals.cacheReadTokens },
    { key: "cacheWrite", label: "Cache write", tokens: totals.cacheCreationTokens },
    { key: "reasoning", label: "Reasoning", tokens: totals.reasoningTokens },
  ];
  const sum = slices.reduce((s, x) => s + x.tokens, 0);
  const callers = [...detail.usageByCaller].sort((a, b) => CALLER_ORDER.indexOf(a.key as never) - CALLER_ORDER.indexOf(b.key as never));
  return {
    byModel: usageRows(detail.usageByModel, (key) => safeText(key, 80) ?? "unknown model"),
    byCaller: usageRows(callers, callerLabel),
    tokens: slices.map((s) => ({ ...s, value: formatTokens(s.tokens), pct: sum > 0 ? Math.round((s.tokens / sum) * 1000) / 10 : 0 })),
    totalTokens: formatTokens(totals.totalTokens),
    requests: detail.failures.requests.toLocaleString("en-US"),
    failed: detail.failures.failed.toLocaleString("en-US"),
    failedRate: detail.failures.requests > 0 ? `${(detail.failures.rate * 100).toFixed(1)}%` : "–",
    p50: formatLatency(detail.latency.p50Ms),
    p95: formatLatency(detail.latency.p95Ms),
    mean: formatLatency(detail.latency.meanMs),
    empty: detail.failures.requests === 0 && totals.totalTokens === 0,
  };
}

// ---------------------------------------------------------------------------
// Cooldowns and the token lifecycle.
// ---------------------------------------------------------------------------

export interface CooldownView {
  key: string;
  scope: string;
  reason?: string;
  liftsLabel: string;
  backoff?: string;
}

/** Every unexpired cooldown: the live heartbeat's full list when there is one, else what Bob last recorded. */
export function buildCooldowns(detail: AccountDetailWire, live: ProxyAccountWire | undefined, now: Date): CooldownView[] {
  const source = live?.cooldowns?.length
    ? live.cooldowns.map((c) => ({ scope: c.scope, model: c.model, reason: c.reason, retryAt: c.retryAt, httpStatus: c.httpStatus, backoffLevel: c.backoffLevel }))
    : detail.account.cooldowns.map((c) => ({ ...c, backoffLevel: undefined as number | undefined }));
  return source
    .filter((c) => Date.parse(c.retryAt) > now.getTime())
    .sort((a, b) => Date.parse(a.retryAt) - Date.parse(b.retryAt))
    .map((c) => {
      const model = safeText(c.model, 80);
      const reason = [safeText(c.reason, 120), c.httpStatus ? `HTTP ${c.httpStatus}` : null].filter(Boolean).join(" · ");
      return {
        key: `${c.scope}|${c.model ?? ""}`,
        scope: model ? `Model ${model}` : "Whole account",
        ...(reason ? { reason } : {}),
        liftsLabel: `lifts ${formatClock(c.retryAt, now)} (in ${formatSpan(Date.parse(c.retryAt) - now.getTime())})`,
        ...(typeof c.backoffLevel === "number" ? { backoff: `backoff level ${c.backoffLevel}` } : {}),
      };
    });
}

export interface LifecycleRow {
  label: string;
  value: string;
  tone: "ok" | "warn" | "bad" | "info";
}

export function buildTokenLifecycle(detail: AccountDetailWire, live: ProxyAccountWire | undefined, now: Date): LifecycleRow[] {
  const token = live?.token;
  const rows: LifecycleRow[] = [];
  const when = (iso: string | undefined, future: string, past: string) => {
    if (!iso) return undefined;
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return undefined;
    return at > now.getTime() ? `${future} ${formatSpan(at - now.getTime())} (${formatClock(iso, now)})` : `${past} ${formatSpan(now.getTime() - at)} ago`;
  };
  if (token?.requiresSignIn || detail.account.requiresSignIn) rows.push({ label: "Sign-in", value: "needs a fresh sign-in", tone: "bad" });
  const expires = when(token?.expiresAt, "in", "expired");
  if (expires) rows.push({ label: "Access token expires", value: expires, tone: token?.expiresAt && Date.parse(token.expiresAt) < now.getTime() ? "bad" : "info" });
  const next = when(token?.nextRefreshAt, "in", "was due");
  if (next) rows.push({ label: "Next refresh", value: next, tone: "info" });
  const last = when(live?.lastRefreshAt, "in", "");
  if (last) rows.push({ label: "Last refresh", value: last.trim(), tone: "ok" });
  if (token?.renewalState) rows.push({ label: "Renewal", value: safeText(token.renewalState, 60) ?? "unknown", tone: token.renewalState === "failed" ? "bad" : "info" });
  if (token?.recoveryStage) rows.push({ label: "Recovery", value: safeText(token.recoveryStage, 60) ?? "unknown", tone: "warn" });
  const error = token?.refreshError;
  const errorText = error ? [safeText(error.code, 40), error.httpStatus ? `HTTP ${error.httpStatus}` : null, safeText(error.message, 160)].filter(Boolean).join(" · ") : detail.account.refreshError ? safeText(detail.account.refreshError, 60) : undefined;
  if (errorText) rows.push({ label: "Refresh error", value: errorText, tone: "bad" });
  const verified = when(token?.inferenceVerifiedAt, "in", "");
  if (verified) rows.push({ label: "Last proved it serves", value: verified.trim(), tone: "ok" });
  if (token?.quotaBlocked) rows.push({ label: "Quota", value: "blocked by the provider", tone: "bad" });
  return rows;
}

// ---------------------------------------------------------------------------
// Runs it served, and models it can serve.
// ---------------------------------------------------------------------------

export interface RunRowView {
  key: string;
  title: string;
  href: string;
  status: string;
  models: string;
  tokens: string;
  requests: string;
  whenLabel: string;
}

export function buildRuns(runs: readonly AccountRunWire[], now: Date): RunRowView[] {
  return runs.map((run) => ({
    key: run.bobSessionId,
    title: safeText(run.workItemTitle ?? run.title, 120) ?? "Untitled session",
    href: run.runId ? `/runs/${encodeURIComponent(run.runId)}` : `/sessions/${encodeURIComponent(run.bobSessionId)}`,
    status: safeText(run.runStatus, 30) ?? "session",
    models: run.models.map((m) => safeText(m, 60)).filter(Boolean).join(", "),
    tokens: `${formatTokens(run.inputTokens)} in · ${formatTokens(run.outputTokens)} out${run.cacheReadTokens ? ` · ${formatTokens(run.cacheReadTokens)} cached` : ""}`,
    requests: `${run.requests} request${run.requests === 1 ? "" : "s"}${run.failed ? ` · ${run.failed} failed` : ""}`,
    whenLabel: formatAgo(run.lastAt, now),
  }));
}

export interface ModelView {
  id: string;
  excluded: boolean;
}

export function buildModels(models: readonly string[], live: ProxyAccountWire | undefined): ModelView[] {
  const excluded = new Set(live?.routing?.excludedModels ?? []);
  return [...new Set(models)].sort().map((id) => ({ id: safeText(id, 120) ?? id, excluded: excluded.has(id) }));
}

// ---------------------------------------------------------------------------
// The governor's view of this account.
// ---------------------------------------------------------------------------

export interface GovernorView {
  accountId: string;
  enabled: boolean;
  slots: number;
  active: number;
  reservePct: number;
  effectiveReservePct: number;
  landingTargetPct: number;
  projectedLandingPct: number;
  shortCeilingPct: number;
  spendablePct: number;
  /** One sentence: why it is or is not spending here. */
  why: string;
  reasons: string[];
  overrides: AccountPolicy;
  /** Which values come from this account's override rather than the defaults. */
  overridden: Array<keyof AccountPolicy>;
}

export function governorAccountId(state: BudgetStateWire, authIndex: string, fallback?: string): string | undefined {
  return state.accounts.find((a) => a.authIndex === authIndex)?.accountId ?? fallback;
}

export function buildGovernorView(policy: BudgetPolicy, verdict: AccountVerdict | undefined, accountId: string): GovernorView {
  const overrides = policy.accounts[accountId] ?? {};
  const enabled = overrides.enabled !== false;
  const reservePct = overrides.reservePct ?? policy.reservePct;
  const landingTargetPct = overrides.landingPct ?? policy.landingPct;
  const shortCeilingPct = overrides.shortCeilingPct ?? policy.shortCeilingPct;
  const reasons = verdict?.reasons ?? [];
  const slots = verdict?.slots ?? 0;
  const active = verdict?.activeBobRuns ?? 0;
  const projected = Math.round(verdict?.projectedLandingPct ?? 0);
  let why: string;
  if (!verdict) why = "The governor has no reading for this account yet.";
  else if (!enabled) why = "Off for Bob: the governor gives it no runs.";
  else if (slots > 0) why = `Spending here: ${slots} more run${slots === 1 ? "" : "s"} cleared${active ? `, ${active} running` : ""}; on course to land at ${projected}% of a ${landingTargetPct}% target.`;
  else if (active > 0 && reasons.includes("pace met by runs in flight")) why = `On pace: ${active} run${active === 1 ? "" : "s"} in flight already spend at the planned rate.`;
  else why = `Not spending here: ${reasons.join("; ") || "nothing to spend before the reset"}.`;
  return {
    accountId,
    enabled,
    slots,
    active,
    reservePct,
    effectiveReservePct: Math.round((verdict?.effectiveReservePct ?? reservePct) * 10) / 10,
    landingTargetPct,
    projectedLandingPct: projected,
    shortCeilingPct,
    spendablePct: Math.round((verdict?.spendablePct ?? 0) * 10) / 10,
    why,
    reasons,
    overrides,
    overridden: (["enabled", "reservePct", "shortCeilingPct", "landingPct"] as const).filter((key) => overrides[key] !== undefined),
  };
}
