/**
 * Account history: what changed about a proxy account between two heartbeats.
 *
 * The gateway keeps each account's last observed transition state (status,
 * disabled, cooldowns, refresh, sign-in) and compares every heartbeat with it.
 * Each difference becomes one event; an unchanged heartbeat yields none. The
 * state holds no free text beyond short codes, so it is safe to store.
 * Control actions taken from Bob are recorded separately, with their user.
 */

import type { ProxyAccountWire } from "./protocol";

export const ACCOUNT_EVENT_KINDS = [
  "added",
  "status",
  "disabled",
  "enabled",
  "cooldown_started",
  "cooldown_cleared",
  "refreshed",
  "refresh_failed",
  "sign_in_required",
  "signed_in",
  "control",
] as const;
export type AccountEventKind = (typeof ACCOUNT_EVENT_KINDS)[number];

export interface AccountCooldownState {
  retryAt: string;
  reason?: string;
  httpStatus?: number;
  backoffLevel?: number;
}

/** What a heartbeat is compared on. Stored as budget_accounts.state. */
export interface AccountEventState {
  status: string;
  disabled: boolean;
  /** By `scope|model` ("credential|" for the whole account). */
  cooldowns: Record<string, AccountCooldownState>;
  lastRefreshAt?: string;
  /** The refresh error's code (or "error" without one); absent when the last refresh did not fail. */
  refreshError?: string;
  requiresSignIn: boolean;
}

export interface AccountTransition {
  kind: AccountEventKind;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  detail?: string;
}

export function accountEventState(account: ProxyAccountWire): AccountEventState {
  const cooldowns: Record<string, AccountCooldownState> = {};
  if (account.cooldowns?.length) {
    for (const c of account.cooldowns) {
      cooldowns[`${c.scope}|${c.model ?? ""}`] = {
        retryAt: c.retryAt,
        ...(c.reason ? { reason: c.reason } : {}),
        ...(c.httpStatus ? { httpStatus: c.httpStatus } : {}),
        ...(c.backoffLevel !== undefined ? { backoffLevel: c.backoffLevel } : {}),
      };
    }
  } else if (account.cooldownUntil) {
    // Daemons that predate the full cooldown list report only the latest one.
    cooldowns["credential|"] = { retryAt: account.cooldownUntil, ...(account.cooldownReason ? { reason: account.cooldownReason } : {}) };
  }
  const error = account.token?.refreshError;
  return {
    status: account.status,
    disabled: account.status === "disabled",
    cooldowns,
    ...(account.lastRefreshAt ? { lastRefreshAt: account.lastRefreshAt } : {}),
    ...(error ? { refreshError: error.code || "error" } : {}),
    requiresSignIn: account.token?.requiresSignIn === true,
  };
}

/** A stored state read back from JSON; anything unreadable is treated as no baseline. */
export function readAccountEventState(value: unknown): AccountEventState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.status !== "string") return undefined;
  const cooldowns: Record<string, AccountCooldownState> = {};
  if (raw.cooldowns && typeof raw.cooldowns === "object") {
    for (const [key, c] of Object.entries(raw.cooldowns as Record<string, unknown>)) {
      const entry = c as Record<string, unknown> | null;
      if (entry && typeof entry.retryAt === "string") cooldowns[key] = entry as unknown as AccountCooldownState;
    }
  }
  return {
    status: raw.status,
    disabled: raw.disabled === true,
    cooldowns,
    ...(typeof raw.lastRefreshAt === "string" ? { lastRefreshAt: raw.lastRefreshAt } : {}),
    ...(typeof raw.refreshError === "string" ? { refreshError: raw.refreshError } : {}),
    requiresSignIn: raw.requiresSignIn === true,
  };
}

const splitKey = (key: string) => {
  const [scope, model] = key.split("|");
  return { scope: scope ?? "credential", ...(model ? { model } : {}) };
};

/**
 * One transition per change between two states, in a stable order. Status
 * changes already explained by a disable/enable or a cooldown are not repeated.
 */
export function diffAccountEventState(before: AccountEventState, after: AccountEventState): AccountTransition[] {
  const out: AccountTransition[] = [];

  if (before.disabled !== after.disabled) {
    out.push({ kind: after.disabled ? "disabled" : "enabled", before: { status: before.status }, after: { status: after.status } });
  }

  let cooldownEvents = 0;
  for (const [key, cooldown] of Object.entries(after.cooldowns)) {
    const previous = before.cooldowns[key];
    // New, or started again after the previous one lifted (a later retry time
    // with a different backoff or status).
    const restarted =
      previous !== undefined &&
      Date.parse(cooldown.retryAt) > Date.parse(previous.retryAt) &&
      (cooldown.backoffLevel !== previous.backoffLevel || cooldown.httpStatus !== previous.httpStatus);
    if (previous === undefined || restarted) {
      out.push({ kind: "cooldown_started", ...(previous ? { before: { ...splitKey(key), ...previous } } : {}), after: { ...splitKey(key), ...cooldown }, ...(cooldown.reason ? { detail: cooldown.reason } : {}) });
      cooldownEvents += 1;
    }
  }
  for (const [key, previous] of Object.entries(before.cooldowns)) {
    if (after.cooldowns[key] === undefined) {
      out.push({ kind: "cooldown_cleared", before: { ...splitKey(key), ...previous } });
      cooldownEvents += 1;
    }
  }

  if (before.status !== after.status && before.disabled === after.disabled) {
    const coolingOnly = (before.status === "cooldown" || after.status === "cooldown") && cooldownEvents > 0;
    if (!coolingOnly) out.push({ kind: "status", before: { status: before.status }, after: { status: after.status } });
  }

  if (after.lastRefreshAt && before.lastRefreshAt && Date.parse(after.lastRefreshAt) > Date.parse(before.lastRefreshAt)) {
    out.push({ kind: "refreshed", before: { lastRefreshAt: before.lastRefreshAt }, after: { lastRefreshAt: after.lastRefreshAt } });
  }
  if (after.refreshError && after.refreshError !== before.refreshError) {
    out.push({ kind: "refresh_failed", ...(before.refreshError ? { before: { code: before.refreshError } } : {}), after: { code: after.refreshError }, detail: after.refreshError });
  }

  if (after.requiresSignIn !== before.requiresSignIn) {
    out.push({ kind: after.requiresSignIn ? "sign_in_required" : "signed_in" });
  }
  return out;
}
