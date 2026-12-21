import type { ProxyAccountWire } from "@bob/ws";
import {
  buildCooldowns,
  buildIdentity,
  buildModels,
  buildQuotaWindows,
  buildRuns,
  buildTokenLifecycle,
  buildUsage,
  describeEvent,
} from "@bob/ws/accounts";
import type {
  AccountDetailWire,
  AccountEventWire,
  AccountRunWire,
  CooldownView,
  EventLine,
  IdentityView,
  LifecycleRow,
  ModelView,
  QuotaPointWire,
  QuotaWindowView,
  RunRowView,
  UsageView,
} from "@bob/ws/accounts";

import { PHONE_RANGE_PHRASES, quotaChart } from "./quota-chart-model";
import type { PhoneRange, QuotaChart } from "./quota-chart-model";

/**
 * One provider account on the phone (2026-12-20 plan, Phase 5): the same
 * sections as the web's account page, built by the same @bob/ws/accounts
 * models, with each quota window drawn as a 24-hour and a weekly chart.
 * Every label here has been through the shared masking helpers.
 */

export interface PhoneQuotaWindow extends QuotaWindowView {
  day: QuotaChart;
  week: QuotaChart;
}

export interface AccountScreenInput {
  detail: AccountDetailWire;
  /** At least a week of quota readings, so both charts and the week-over-week comparison can draw. */
  history: readonly QuotaPointWire[];
  events: readonly AccountEventWire[];
  runs: readonly AccountRunWire[];
  /** Model ids the account (or else its provider) serves. */
  models: readonly string[];
  live?: ProxyAccountWire;
  /** Usage, failures and runs cover this range. */
  range: PhoneRange;
  viewerId?: string | null;
  now: Date;
}

export interface AccountScreenModel {
  identity: IdentityView;
  windows: PhoneQuotaWindow[];
  usage: UsageView;
  cooldowns: CooldownView[];
  lifecycle: LifecycleRow[];
  timeline: EventLine[];
  runs: RunRowView[];
  models: ModelView[];
  rangeLabel: string;
  /** Said when the latest heartbeat does not list the account. */
  liveNote?: string;
}

export function buildAccountScreen(input: AccountScreenInput): AccountScreenModel {
  const { detail, live, now } = input;
  const windows = buildQuotaWindows(detail, input.history, now).map(
    (window): PhoneQuotaWindow => ({ ...window, day: quotaChart(window.points, "24h", now), week: quotaChart(window.points, "7d", now) }),
  );
  return {
    identity: buildIdentity(detail, live, now),
    windows,
    usage: buildUsage(detail),
    cooldowns: buildCooldowns(detail, live, now),
    lifecycle: buildTokenLifecycle(detail, live, now),
    timeline: input.events.map((event) => describeEvent(event, now, input.viewerId)),
    runs: buildRuns(input.runs, now),
    models: buildModels(input.models, live),
    rangeLabel: PHONE_RANGE_PHRASES[input.range],
    ...(live ? {} : { liveNote: "Not in the latest heartbeat, so live state and controls are unavailable." }),
  };
}
