/**
 * Presentation model for the notification matrix.
 *
 * Separate from the screen so the rules are testable without a React Native
 * runtime, and so the ordering and labelling decisions are stated once.
 *
 * The delivery rules themselves are NOT re-implemented here — they live in
 * @bob/notifications/preferences, shared with the gateway and the API. This
 * only decides how they are shown.
 */

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationChannels,
} from "@bob/notifications/preferences";
import type {
  NotificationChannel,
  NotificationOverrides,
  NotificationType,
} from "@bob/notifications/preferences";

/**
 * Blocking events first. The two a person must act on lead the screen rather
 * than being buried under routine chatter — the ordering is the argument the
 * defaults are making, made visible.
 */
const ROW_ORDER: NotificationType[] = [
  "work_item_needs_input",
  "work_item_review_ready",
  "sdlc_waiting_input",
  "sdlc_review",
  "sdlc_failed",
  "daily_plan_ready",
  "daily_review_ready",
  "proxy_unreachable",
  "provider_no_ready_accounts",
  "proxy_account_needs_sign_in",
  "proxy_pool_unavailable",
  "proxy_token_expiring",
  "proxy_refresh_failed",
  "proxy_quota_threshold",
  "budget_projected_miss",
  "budget_reserve_breach",
  "work_item_assigned",
  "work_item_commented",
  "task_completed",
  "batch_completed",
];

/** Human labels. The enum values are Bob's vocabulary, not a person's. */
const ROW_LABELS: Record<NotificationType, string> = {
  work_item_needs_input: "Needs input",
  work_item_review_ready: "Review ready",
  sdlc_waiting_input: "SDLC needs answer",
  sdlc_review: "SDLC ready for review",
  sdlc_failed: "SDLC item failed",
  daily_plan_ready: "Daily plan ready",
  daily_review_ready: "Daily review ready",
  proxy_unreachable: "Proxy unreachable",
  provider_no_ready_accounts: "No ready account",
  proxy_account_needs_sign_in: "Account needs sign-in",
  proxy_pool_unavailable: "Pool without an account",
  proxy_token_expiring: "Token about to expire",
  proxy_refresh_failed: "Token refresh failed",
  proxy_quota_threshold: "Weekly quota 80% / 95%",
  budget_projected_miss: "Budget about to lapse",
  budget_reserve_breach: "Reserve in use by Bob",
  work_item_assigned: "Assigned to me",
  work_item_commented: "Commented",
  task_completed: "Task completed",
  batch_completed: "Batch completed",
};

/** One line each, so a person can tell the rows apart without guessing. */
const ROW_HINTS: Record<NotificationType, string> = {
  work_item_needs_input: "An agent is blocked waiting on you",
  work_item_review_ready: "Work is ready for your review",
  sdlc_waiting_input: "An SDLC item is waiting on your answer",
  sdlc_review: "An SDLC item is ready for your review",
  sdlc_failed: "An SDLC item failed and needs a look",
  daily_plan_ready: "Today's plan is waiting for your approval",
  daily_review_ready: "The day's review is ready to read",
  proxy_unreachable: "The inference proxy cannot be reached; no run can be served",
  provider_no_ready_accounts: "A provider has no ready account on the proxy",
  proxy_account_needs_sign_in: "A proxy account has needed signing in again for 15 minutes",
  proxy_pool_unavailable: "One of Bob's pools has no usable account for a provider",
  proxy_token_expiring: "An account's token expires within a day and has not been renewed",
  proxy_refresh_failed: "The proxy could not refresh an account's token",
  proxy_quota_threshold: "An account passed 80% or 95% of a weekly window",
  budget_projected_miss: "A subscription will reset with much of its week unused",
  budget_reserve_breach: "Bob's runs are using the budget held back for you",
  work_item_assigned: "A work item was assigned to you",
  work_item_commented: "Someone commented on your work item",
  task_completed: "A single task finished",
  batch_completed: "A dispatch batch finished",
};

export const CHANNEL_LABELS: Record<NotificationChannel, string> = {
  push: "Push",
  email: "Email",
  in_app: "In-app",
};

export interface MatrixInput {
  masters: { push: boolean; email: boolean };
  overrides: NotificationOverrides;
}

export interface MatrixCell {
  channel: NotificationChannel;
  enabled: boolean;
  /**
   * True when the channel's master switch is off. The row reads as inert, but
   * `enabled` still carries the person's stored choice so it returns intact
   * when they re-enable the channel.
   */
  disabled: boolean;
}

export interface MatrixRow {
  type: NotificationType;
  label: string;
  hint: string;
  channels: Record<NotificationChannel, MatrixCell>;
}

function cellEnabled(
  type: NotificationType,
  channel: NotificationChannel,
  overrides: NotificationOverrides,
): boolean {
  return overrides[type]?.[channel] ?? DEFAULT_NOTIFICATION_PREFERENCES[type][channel];
}

function channelDisabled(
  channel: NotificationChannel,
  masters: MatrixInput["masters"],
): boolean {
  // In-app is not governed by a master switch: it is the record of what
  // happened, and muting a phone must not erase history.
  if (channel === "in_app") return false;
  return channel === "push" ? !masters.push : !masters.email;
}

export function buildNotificationMatrix({ masters, overrides }: MatrixInput): MatrixRow[] {
  return ROW_ORDER.map((type) => ({
    type,
    label: ROW_LABELS[type],
    hint: ROW_HINTS[type],
    channels: Object.fromEntries(
      notificationChannels.map((channel) => [
        channel,
        {
          channel,
          enabled: cellEnabled(type, channel, overrides),
          disabled: channelDisabled(channel, masters),
        },
      ]),
    ) as Record<NotificationChannel, MatrixCell>,
  }));
}

/**
 * The one-line subtitle on the settings index. It has to be true at a glance —
 * a count of switches would be accurate and useless.
 */
export function summariseNotificationPreferences({ masters, overrides }: MatrixInput): string {
  if (!masters.push) return "Push off";

  const pushing = ROW_ORDER.filter((type) => cellEnabled(type, "push", overrides));
  if (pushing.length === ROW_ORDER.length) return "All events";
  if (pushing.length === 0) return "No push events";

  // "Blocking events" is whatever the defaults push: an agent waiting on a
  // person, work ready for review, and a proxy outage. Derived from the
  // defaults rather than listed here, so adding a blocking event cannot turn
  // the untouched posture into "4 events".
  const defaultPush = ROW_ORDER.filter((type) => DEFAULT_NOTIFICATION_PREFERENCES[type].push);
  const isDefaultPosture =
    pushing.length === defaultPush.length && defaultPush.every((type) => pushing.includes(type));
  if (isDefaultPosture) return "Blocking events only";

  return `${pushing.length} event${pushing.length === 1 ? "" : "s"}`;
}
