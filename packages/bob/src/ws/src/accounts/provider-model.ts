/**
 * The providers index and the provider page (2026-12-20 plan, Phase 3): one
 * row per provider, one card per account, the reset timeline for the next
 * seven days and the weekly-use comparison. Pure; see accounts-model.ts for
 * the sources and the safety rules.
 */
import type { HostSnapshotWire, ProxyAccountWire } from "../index.js";

import {
  accountHref,
  accountKey,
  accountName,
  accountTone,
  buildMeters,
  buildSpark,
  CALLER_ORDER,
  CALLER_SHORT,
  coolingLabel,
  dedupeAccounts,
  formatAgo,
  formatClock,
  formatLatency,
  formatSpan,
  formatTokens,
  liveAccount,
  planLabel,
  providerLabel,
  safeText,
  STATUS_LABELS,
  sumUsage,
  tokenLabel,
  weeklyMeter,
  windowLabel,
  type AccountDetailWire,
  type AccountRange,
  type AccountSummaryWire,
  type AccountTone,
  type AccountUsageWire,
  type CallerKey,
  type MeterView,
  type SparkBar,
} from "./accounts-model.js";

// ---------------------------------------------------------------------------
// Providers index.
// ---------------------------------------------------------------------------

export interface ProviderIndexRow {
  provider: string;
  label: string;
  href: string;
  accounts: number;
  ready: number;
  cooling: number;
  errored: number;
  disabled: number;
  /** "2 ready · 1 cooling down" */
  statusLabel: string;
  tone: "ok" | "warn" | "bad" | "idle";
  /** Mean share of the weekly window left across metered accounts; null when none is metered. */
  capacityLeftPct: number | null;
  capacityLabel: string;
  nextResetLabel: string;
  inFlight: number | null;
  /** Share of the last 24 hours' tokens by caller, in CALLER_ORDER. */
  usage: Array<{ caller: string; label: string; pct: number }>;
  usageLabel: string;
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function buildProvidersIndex(accounts: readonly AccountSummaryWire[], snapshot: HostSnapshotWire | null | undefined, now: Date): ProviderIndexRow[] {
  const byProvider = new Map<string, AccountSummaryWire[]>();
  for (const account of dedupeAccounts(accounts)) {
    byProvider.set(account.provider, [...(byProvider.get(account.provider) ?? []), account]);
  }
  const inFlight = snapshot?.proxy?.inFlight;
  return [...byProvider.entries()]
    .map(([provider, list]): ProviderIndexRow => {
      const live = list.filter((a) => !a.stale);
      const ready = live.filter((a) => a.status === "ready").length;
      const cooling = live.filter((a) => a.status === "cooldown").length;
      const disabled = live.filter((a) => a.status === "disabled").length;
      const errored = live.length - ready - cooling - disabled;
      const statusLabel =
        [ready ? `${ready} ready` : null, cooling ? `${cooling} cooling down` : null, errored ? `${errored} need${errored === 1 ? "s" : ""} attention` : null, disabled ? `${disabled} disabled` : null]
          .filter(Boolean)
          .join(" · ") || "nothing reported in 24h";
      const tone: ProviderIndexRow["tone"] = ready > 0 ? (errored > 0 || cooling > 0 ? "warn" : "ok") : cooling + errored > 0 ? "bad" : "idle";

      const weekly = live.map((a) => weeklyMeter(a.meters)).filter((m): m is NonNullable<typeof m> => Boolean(m));
      const capacityLeftPct = weekly.length ? Math.round(weekly.reduce((s, m) => s + (100 - Math.min(100, Math.max(0, m.usedPercent))), 0) / weekly.length) : null;
      const capacityLabel =
        capacityLeftPct === null ? "no weekly meter" : `${capacityLeftPct}% of the week left${weekly.length > 1 ? ` on average across ${weekly.length}` : ""}`;

      const resets = live
        .flatMap((a) => a.meters.filter((m) => m.resetsAt && Date.parse(m.resetsAt) > now.getTime()).map((m) => ({ at: m.resetsAt!, window: m.window, name: accountName(a.label, a.authIndex) })))
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const next = resets.find((r) => r.window === "weekly") ?? resets[0];
      const nextResetLabel = next ? `${windowLabel(next.window)} · ${next.name} · ${formatClock(next.at, now)} (in ${formatSpan(Date.parse(next.at) - now.getTime())})` : "no reset known";

      const tokens: Record<string, number> = {};
      for (const account of list) {
        for (const [caller, use] of Object.entries(account.usage24h.byCaller)) tokens[caller] = (tokens[caller] ?? 0) + use.totalTokens;
      }
      const total = Object.values(tokens).reduce((s, n) => s + n, 0);
      const usage = CALLER_ORDER.map((caller) => ({ caller, label: CALLER_SHORT[caller]!, pct: total > 0 ? Math.round(((tokens[caller] ?? 0) / total) * 100) : 0 }));
      const usageLabel = total > 0 ? `${usage.filter((u) => u.pct > 0).map((u) => `${u.label} ${u.pct}%`).join(" · ")} of ${formatTokens(total)} tokens in 24h` : "no use in 24h";

      return {
        provider,
        label: providerLabel(provider),
        href: `/providers/${encodeURIComponent(provider)}`,
        accounts: list.length,
        ready,
        cooling,
        errored,
        disabled,
        statusLabel,
        tone,
        capacityLeftPct,
        capacityLabel,
        nextResetLabel,
        inFlight: inFlight ? (inFlight.byProvider[provider] ?? 0) : null,
        usage,
        usageLabel,
      };
    })
    .sort((a, b) => b.accounts - a.accounts || a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------
// Account cards on the provider page.
// ---------------------------------------------------------------------------

export interface AccountCardChip {
  label: string;
  title: string;
}

export interface AccountCardModel {
  key: string;
  accountId: string;
  authIndex: string | null;
  provider: string;
  name: string;
  href?: string;
  tone: AccountTone;
  statusLabel: string;
  /** "Max 20x · token renews in 6h · checked 2m ago" */
  sub: string;
  chips: AccountCardChip[];
  meters: MeterView[];
  stats: Array<{ label: string; value: string }>;
  spark: SparkBar[];
  inFlight?: number;
}

const CALLER_CHIP: Record<CallerKey, string> = { bob: "Bob", server: "Server", everyone: "You" };
const CALLER_TITLE: Record<CallerKey, string> = { bob: "Bob's runs may use this account", server: "Bob's server-side inference may use this account", everyone: "Your own and every other client's requests may use this account" };

/** Pool chips: which callers the proxy lets use this account. `undefined` when the pools are not known. */
export function accessChips(allowed: readonly CallerKey[] | undefined): AccountCardChip[] {
  if (!allowed) return [];
  if (allowed.length === 0) return [{ label: "No caller", title: "No pool lists this account; requests reach it only through a fallback" }];
  if (allowed.length === 3) return [{ label: "Everyone", title: "Every caller may use this account" }];
  return allowed.map((caller) => ({ label: CALLER_CHIP[caller], title: CALLER_TITLE[caller] }));
}

export interface AccountCardInput {
  summary: AccountSummaryWire;
  live?: ProxyAccountWire;
  /** accounts.usage rows for this account over the range, by hour or day. */
  usage?: readonly AccountUsageWire[];
  allowed?: readonly CallerKey[];
  range: AccountRange;
  now: Date;
}

export function buildAccountCard(input: AccountCardInput): AccountCardModel {
  const { summary, live, now } = input;
  const tone = accountTone(summary.status, summary.stale);
  const cooling = coolingLabel(summary, now);
  const sub = [
    planLabel(live?.plan),
    summary.status === "cooldown" ? cooling : null,
    summary.requiresSignIn ? "needs a fresh sign-in" : tokenLabel(live, now),
    summary.status === "error" ? safeText(summary.detail, 80) : null,
    `checked ${formatAgo(summary.updatedAt, now)}`,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const rows = input.usage ?? [];
  const totals = sumUsage(rows);
  const href = accountHref(summary.provider, summary.authIndex);
  return {
    key: accountKey(summary),
    accountId: summary.accountId,
    authIndex: summary.authIndex,
    provider: summary.provider,
    name: accountName(summary.label, summary.authIndex),
    ...(href ? { href } : {}),
    tone,
    statusLabel: STATUS_LABELS[tone],
    sub,
    chips: accessChips(input.allowed),
    meters: buildMeters(summary.meters, now),
    stats: [
      { label: "Requests", value: input.usage ? totals.requests.toLocaleString("en-US") : "–" },
      { label: "Failed", value: input.usage && totals.requests > 0 ? `${(totals.failedRate * 100).toFixed(1)}%` : "–" },
      { label: "p95", value: formatLatency(totals.p95Ms) },
    ],
    spark: buildSpark(rows, input.range, now),
    ...(typeof live?.inFlight === "number" ? { inFlight: live.inFlight } : {}),
  };
}

export function buildAccountCards(
  accounts: readonly AccountSummaryWire[],
  provider: string,
  options: { snapshot?: HostSnapshotWire | null; usage?: Record<string, readonly AccountUsageWire[] | undefined>; allowed?: (authIndex: string | null) => CallerKey[] | undefined; range: AccountRange; now: Date },
): AccountCardModel[] {
  return dedupeAccounts(accounts)
    .filter((a) => a.provider === provider)
    .sort((a, b) => Number(a.stale) - Number(b.stale) || accountName(a.label).localeCompare(accountName(b.label)))
    .map((summary) => {
      const live = liveAccount(options.snapshot, summary.authIndex);
      const usage = summary.authIndex ? options.usage?.[summary.authIndex] : undefined;
      const allowed = options.allowed?.(summary.authIndex);
      return buildAccountCard({ summary, ...(live ? { live } : {}), ...(usage ? { usage } : {}), ...(allowed ? { allowed } : {}), range: options.range, now: options.now });
    });
}

/** The header line on the provider page: "Routing: round-robin · affinity on · 1 in flight". */
export function providerHeadline(provider: string, cards: readonly AccountCardModel[], snapshot: HostSnapshotWire | null | undefined, routing?: { strategy: string | null; sessionAffinity: boolean | null }): string {
  const parts: string[] = [];
  if (routing) parts.push(`Routing: ${routing.strategy ?? "round-robin"} · affinity ${routing.sessionAffinity ? "on" : "off"}`);
  const inFlight = snapshot?.proxy?.inFlight?.byProvider[provider];
  if (typeof inFlight === "number") parts.push(`${inFlight} in flight`);
  const ready = cards.filter((c) => c.tone === "ready").length;
  parts.push(`${ready} of ${plural(cards.length, "account")} ready`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Reset timeline: the next seven days.
// ---------------------------------------------------------------------------

export interface ResetMarker {
  key: string;
  window: string;
  label: string;
  /** 0–100 along the timeline. */
  offsetPct: number;
  at: string;
  usedPct: number;
  title: string;
}

export interface ResetTimeline {
  days: Array<{ label: string; offsetPct: number }>;
  rows: Array<{ key: string; name: string; href?: string; markers: ResetMarker[] }>;
  empty: boolean;
}

export function buildResetTimeline(accounts: readonly AccountSummaryWire[], provider: string, now: Date, days = 7): ResetTimeline {
  const span = days * 86_400_000;
  const start = now.getTime();
  const dayMarks: ResetTimeline["days"] = [];
  const firstMidnight = new Date(now);
  firstMidnight.setHours(24, 0, 0, 0);
  for (let t = firstMidnight.getTime(); t < start + span; t += 86_400_000) {
    dayMarks.push({ label: new Date(t).toLocaleDateString("en-GB", { weekday: "short" }), offsetPct: ((t - start) / span) * 100 });
  }
  const rows = dedupeAccounts(accounts)
    .filter((a) => a.provider === provider && !a.stale)
    .map((account) => {
      const name = accountName(account.label, account.authIndex);
      const markers = account.meters
        .filter((m) => m.resetsAt && Date.parse(m.resetsAt) > start && Date.parse(m.resetsAt) <= start + span)
        .map((m): ResetMarker => {
          const at = Date.parse(m.resetsAt!);
          const usedPct = Math.round(Math.min(100, Math.max(0, m.usedPercent)));
          return {
            key: `${accountKey(account)}|${m.window}`,
            window: m.window,
            label: windowLabel(m.window),
            offsetPct: ((at - start) / span) * 100,
            at: m.resetsAt!,
            usedPct,
            title: `${name}: ${windowLabel(m.window)} resets ${formatClock(m.resetsAt, now)} (in ${formatSpan(at - start)}), ${usedPct}% used now`,
          };
        })
        .sort((a, b) => a.offsetPct - b.offsetPct);
      const href = accountHref(account.provider, account.authIndex);
      return { key: accountKey(account), name, ...(href ? { href } : {}), markers };
    });
  return { days: dayMarks, rows, empty: rows.every((r) => r.markers.length === 0) };
}

// ---------------------------------------------------------------------------
// Weekly use, account against account.
// ---------------------------------------------------------------------------

export interface WeeklyCompareRow {
  key: string;
  name: string;
  href?: string;
  /** Weekly window used now; null when the account has no weekly meter. */
  weekUsedPct: number | null;
  weekLabel: string;
  /** Tokens over the selected range by caller, as shares of this account's total. */
  callers: Array<{ caller: string; label: string; pct: number; tokens: number }>;
  totalTokens: number;
  /** This account's share of the provider's tokens over the range. */
  sharePct: number;
}

export function buildWeeklyComparison(
  accounts: readonly AccountSummaryWire[],
  provider: string,
  details: Record<string, AccountDetailWire | undefined>,
  now: Date,
): WeeklyCompareRow[] {
  const list = dedupeAccounts(accounts).filter((a) => a.provider === provider && !a.stale);
  const totals = list.map((a) => (a.authIndex ? (details[a.authIndex]?.usageByCaller ?? []).reduce((s, r) => s + r.totalTokens, 0) : 0));
  const providerTotal = totals.reduce((s, n) => s + n, 0);
  return list.map((account, i) => {
    const weekly = weeklyMeter(account.meters);
    const used = weekly ? Math.round(Math.min(100, Math.max(0, weekly.usedPercent))) : null;
    const rows = account.authIndex ? (details[account.authIndex]?.usageByCaller ?? []) : [];
    const total = totals[i]!;
    const href = accountHref(account.provider, account.authIndex);
    return {
      key: accountKey(account),
      name: accountName(account.label, account.authIndex),
      ...(href ? { href } : {}),
      weekUsedPct: used,
      weekLabel: used === null ? "no weekly meter" : `${used}% of the week used${weekly?.resetsAt ? ` · resets ${formatClock(weekly.resetsAt, now)}` : ""}`,
      callers: CALLER_ORDER.map((caller) => {
        const tokens = rows.filter((r) => r.key === caller).reduce((s, r) => s + r.totalTokens, 0);
        return { caller, label: CALLER_SHORT[caller]!, tokens, pct: total > 0 ? Math.round((tokens / total) * 100) : 0 };
      }),
      totalTokens: total,
      sharePct: providerTotal > 0 ? Math.round((total / providerTotal) * 100) : 0,
    };
  });
}
