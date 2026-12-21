import type { HostSnapshotWire } from "@bob/ws";
import { providerLabel } from "@bob/ws";
import {
  accountName,
  allowedCallers,
  buildAccountCards,
  buildResetTimeline,
  buildWeeklyComparison,
  dedupeAccounts,
  providerHeadline,
  safeText,
  weeklyMeter,
} from "@bob/ws/accounts";
import type {
  AccountCardModel,
  AccountDetailWire,
  AccountSummaryWire,
  AccountUsageWire,
  PoolGrid,
  ResetTimeline,
  WeeklyCompareRow,
} from "@bob/ws/accounts";

import type { ProviderKey } from "~/features/tablet/dashboard";

import type { PhoneRange } from "./quota-chart-model";

/**
 * A provider's accounts on the phone (2026-12-20 plan, Phase 5): the same
 * cards, reset timeline and weekly comparison as the web's provider page,
 * from the same @bob/ws/accounts models, over the phone's two ranges.
 */

// ---------------------------------------------------------------------------
// The route: /providers/<provider>.
// ---------------------------------------------------------------------------

const AGENT_PROVIDERS: Record<string, ProviderKey> = {
  claude: "claude",
  codex: "codex",
  grok: "grok",
  cursor: "cursor-agent",
  "cursor-agent": "cursor-agent",
};

export interface ProviderRoute {
  /** The proxy's provider id, which accounts are keyed by. */
  accountsProvider: string;
  /** The agent whose runs the screen lists; null for a provider only the proxy knows (Kimi, Gemini). */
  runsProvider: ProviderKey | null;
  label: string;
}

/**
 * Read the route's provider. Agents keep their run history; any other
 * provider the proxy holds accounts for still gets its accounts.
 */
export function providerRoute(param: string | string[] | undefined): ProviderRoute {
  const raw = (Array.isArray(param) ? param[0] : param)?.trim().toLowerCase() ?? "";
  const runsProvider = AGENT_PROVIDERS[raw] ?? (raw === "" ? "codex" : null);
  const accountsProvider = runsProvider ?? safeText(raw, 40) ?? "codex";
  return { accountsProvider, runsProvider, label: providerLabel(accountsProvider) };
}

// ---------------------------------------------------------------------------
// The accounts section.
// ---------------------------------------------------------------------------

export interface ProviderAccountsInput {
  accounts: readonly AccountSummaryWire[];
  provider: string;
  snapshot: HostSnapshotWire | null;
  /** accounts.usage rows per account index, by hour over the range. */
  usage: Record<string, readonly AccountUsageWire[] | undefined>;
  /** accounts.detail per account index, for the comparison's callers. */
  details: Record<string, AccountDetailWire | undefined>;
  /** Owners only, once the proxy's pools are read: the caller chips. */
  grid?: PoolGrid;
  range: PhoneRange;
  now: Date;
}

export interface UpcomingReset {
  key: string;
  text: string;
  usedPct: number;
}

export interface ProviderAccountsModel {
  cards: AccountCardModel[];
  headline: string;
  timeline: ResetTimeline;
  /** The next resets across every account, soonest first. */
  upcoming: UpcomingReset[];
  compare: WeeklyCompareRow[];
  /** "Claude B reports no weekly meter yet…" */
  unmetered?: string;
  empty: boolean;
}

export function buildProviderAccounts(input: ProviderAccountsInput): ProviderAccountsModel {
  const { provider, now, grid } = input;
  const accounts = dedupeAccounts(input.accounts).filter((a) => a.provider === provider);
  const cards = buildAccountCards(accounts, provider, {
    snapshot: input.snapshot,
    usage: input.usage,
    allowed: (authIndex) => (grid && authIndex ? allowedCallers(grid, { authIndex, provider }) : undefined),
    range: input.range,
    now,
  });
  const timeline = buildResetTimeline(accounts, provider, now);
  const upcoming = timeline.rows
    .flatMap((row) => row.markers)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(0, 6)
    .map((marker) => ({ key: marker.key, text: marker.title, usedPct: marker.usedPct }));
  const unmeteredNames = accounts.filter((a) => !a.stale && !weeklyMeter(a.meters)).map((a) => accountName(a.label, a.authIndex));
  return {
    cards,
    headline: providerHeadline(provider, cards, input.snapshot),
    timeline,
    upcoming,
    compare: buildWeeklyComparison(accounts, provider, input.details, now),
    ...(unmeteredNames.length
      ? { unmetered: `${unmeteredNames.join(", ")} report${unmeteredNames.length === 1 ? "s" : ""} no weekly meter yet; the proxy host's poller fills it within five minutes once it covers this provider.` }
      : {}),
    empty: cards.length === 0,
  };
}
