/**
 * Account history: what changed about a proxy account between two heartbeats.
 *
 * The gateway keeps each account's last observed transition state (status,
 * disabled, cooldowns, refresh, sign-in) and compares every heartbeat with it.
 * Each difference becomes one event; an unchanged heartbeat yields none. The
 * state holds no free text beyond short codes, so it is safe to store.
 * Control actions taken from Bob are recorded separately, with their user.
 *
 * Two kinds feed pushes (2026-12-20 plan, Phase 5) and need memory across
 * heartbeats, so the stored state is *settled* against the previous one
 * before it is compared (`settleAccountEventState`):
 * - `quota_threshold`: a weekly window crossed 80% or 95%. The band holds
 *   until use drops 5 points below it or the window resets, so a reading that
 *   wobbles around a threshold pushes once.
 * - `token_expiring`: the token expires within a day, its renewal is not
 *   verified (never renewed yet, or retrying after a failure), and Bob saw
 *   this same token more than a day before it expires. Short-lived tokens
 *   (Claude's hours, Kimi's minutes) renew on schedule and never arm.
 * A state stored before these fields existed has no baseline for them: the
 * first heartbeat records them silently, so a deploy pushes nothing.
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
  "quota_threshold",
  "token_expiring",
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
  /** Weekly windows by key (`weekly`, or `<model>·weekly` for a per-model meter). */
  quota?: Record<string, AccountQuotaState>;
  token?: AccountTokenState;
}

/** The weekly thresholds worth a push, highest last. */
export const QUOTA_THRESHOLDS = [80, 95] as const;
/** A band re-arms once use is this many points below it. */
export const QUOTA_REARM_MARGIN = 5;
/** How far ahead an unrenewed token's expiry is worth a push. */
export const TOKEN_EXPIRY_WARNING_MS = 24 * 3_600_000;
/** Renewal states where the proxy has not shown it can renew the token. */
const UNVERIFIED_RENEWAL = new Set(["awaiting_first_renewal", "retry_scheduled"]);
const MAX_QUOTA_WINDOWS = 20;

export interface AccountQuotaState {
  /** The highest threshold reached (0 below 80), after hysteresis. */
  band: number;
  usedPercent: number;
  resetsAt?: string;
}

export interface AccountTokenState {
  expiresAt: string;
  renewalState?: string;
  /** Bob has seen this token more than a day before it expires. */
  armed: boolean;
  /** Within a day of expiry and not renewable as far as the proxy knows; set once armed. */
  due: boolean;
  /** Due and armed: the state a push is about. */
  expiring: boolean;
  /** This token has already been pushed about; set once, kept while it is the same token. */
  notified?: boolean;
}

export interface AccountTransition {
  kind: AccountEventKind;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  detail?: string;
}

const isWeekly = (meter: { window: string; windowMinutes?: number }) => meter.window === "weekly" || meter.windowMinutes === 10_080;

/** The highest threshold a reading reaches, or 0. */
export function quotaBand(usedPercent: number): number {
  let band = 0;
  for (const threshold of QUOTA_THRESHOLDS) if (usedPercent >= threshold) band = threshold;
  return band;
}

function quotaOf(account: ProxyAccountWire): Record<string, AccountQuotaState> | undefined {
  const out: Record<string, AccountQuotaState> = {};
  const add = (key: string, meter: { usedPercent: number; resetsAt?: string }) => {
    if (Object.keys(out).length >= MAX_QUOTA_WINDOWS || !Number.isFinite(meter.usedPercent)) return;
    const usedPercent = Math.min(100, Math.max(0, meter.usedPercent));
    out[key] = { band: quotaBand(usedPercent), usedPercent, ...(meter.resetsAt ? { resetsAt: meter.resetsAt } : {}) };
  };
  for (const meter of account.meters ?? []) if (isWeekly(meter)) add(meter.window, meter);
  for (const [model, meters] of Object.entries(account.modelMeters ?? {})) {
    for (const meter of meters) if (isWeekly(meter)) add(`${model}·${meter.window}`, meter);
  }
  return Object.keys(out).length ? out : undefined;
}

function tokenOf(account: ProxyAccountWire, now: Date): AccountTokenState | undefined {
  const expiresAt = account.token?.expiresAt;
  const expires = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (!expiresAt || !Number.isFinite(expires)) return undefined;
  const left = expires - now.getTime();
  const renewalState = account.token?.renewalState;
  const due = left > 0 && left <= TOKEN_EXPIRY_WARNING_MS && renewalState !== undefined && UNVERIFIED_RENEWAL.has(renewalState);
  return { expiresAt, ...(renewalState ? { renewalState } : {}), armed: left > TOKEN_EXPIRY_WARNING_MS, due, expiring: false };
}

export function accountEventState(account: ProxyAccountWire, now = new Date()): AccountEventState {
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
  const quota = quotaOf(account);
  const token = tokenOf(account, now);
  return {
    status: account.status,
    disabled: account.status === "disabled",
    cooldowns,
    ...(account.lastRefreshAt ? { lastRefreshAt: account.lastRefreshAt } : {}),
    ...(error ? { refreshError: error.code || "error" } : {}),
    requiresSignIn: account.token?.requiresSignIn === true,
    // Always present from this gateway on, so a later meter has a baseline.
    quota: quota ?? {},
    ...(token ? { token } : {}),
  };
}

/**
 * A new window, not the same one re-read. Some providers send the reset as
 * seconds-from-now, so the same window's `resetsAt` drifts by a few seconds
 * between readings; only a jump of more than an hour is a reset.
 */
const RESET_JUMP_MS = 3_600_000;
const isReset = (before: AccountQuotaState, after: AccountQuotaState) =>
  Boolean(before.resetsAt && after.resetsAt && Date.parse(after.resetsAt) - Date.parse(before.resetsAt) > RESET_JUMP_MS);

/**
 * The state to store and compare: `after` with the memory only a sequence of
 * heartbeats has. Quota bands hold until use falls `QUOTA_REARM_MARGIN` below
 * them or the window resets; a window missing from one heartbeat (meters not
 * captured yet after a proxy restart) keeps its stored reading, so its return
 * is not a new crossing. A token stays armed while it is the same token, is
 * `expiring` once armed and due, and stays `notified` once it has been, so a
 * renewal state that flickers cannot push twice for one token. A before-state
 * without these fields (stored by an older gateway) gives no memory.
 */
export function settleAccountEventState(before: AccountEventState, after: AccountEventState): AccountEventState {
  const settled: AccountEventState = { ...after };
  if (after.quota) {
    const quota: Record<string, AccountQuotaState> = {};
    for (const [key, current] of Object.entries(after.quota)) {
      const previous = before.quota?.[key];
      let band = current.band;
      if (previous && !isReset(previous, current) && current.band < previous.band && current.usedPercent >= previous.band - QUOTA_REARM_MARGIN) band = previous.band;
      quota[key] = { ...current, band };
    }
    for (const [key, previous] of Object.entries(before.quota ?? {})) {
      if (!(key in quota) && Object.keys(quota).length < MAX_QUOTA_WINDOWS) quota[key] = previous;
    }
    settled.quota = quota;
  }
  if (after.token) {
    const sameToken = before.token?.expiresAt === after.token.expiresAt;
    const armed = after.token.armed || (sameToken && before.token?.armed === true);
    const expiring = armed && after.token.due;
    const notified = expiring || (sameToken && before.token?.notified === true);
    settled.token = { ...after.token, armed, expiring, ...(notified ? { notified: true } : {}) };
  }
  return settled;
}

const readQuota = (value: unknown): Record<string, AccountQuotaState> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, AccountQuotaState> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>).slice(0, MAX_QUOTA_WINDOWS)) {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || typeof entry.band !== "number" || typeof entry.usedPercent !== "number") continue;
    out[key] = { band: entry.band, usedPercent: entry.usedPercent, ...(typeof entry.resetsAt === "string" ? { resetsAt: entry.resetsAt } : {}) };
  }
  return out;
};

const readToken = (value: unknown): AccountTokenState | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.expiresAt !== "string") return undefined;
  return {
    expiresAt: raw.expiresAt,
    ...(typeof raw.renewalState === "string" ? { renewalState: raw.renewalState } : {}),
    armed: raw.armed === true,
    due: raw.due === true,
    expiring: raw.expiring === true,
    ...(raw.notified === true ? { notified: true } : {}),
  };
};

/** A stored state read back from JSON; anything unreadable is treated as no baseline. */
export function readAccountEventState(value: unknown): AccountEventState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.status !== "string") return undefined;
  const token = readToken(raw.token);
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
    // Absent (not empty) when an older gateway stored the state: no baseline.
    ...("quota" in raw ? { quota: readQuota(raw.quota) ?? {} } : {}),
    ...(token ? { token } : {}),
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

  // Pushes. Each needs a baseline from a gateway that stored these fields.
  if (before.quota !== undefined) {
    for (const [key, current] of Object.entries(after.quota ?? {})) {
      const previous = before.quota[key];
      const from = previous && !isReset(previous, current) ? previous.band : 0;
      if (current.band > from) {
        out.push({ kind: "quota_threshold", ...(previous ? { before: { window: key, band: previous.band, usedPercent: previous.usedPercent } } : {}), after: { window: key, band: current.band, usedPercent: current.usedPercent, ...(current.resetsAt ? { resetsAt: current.resetsAt } : {}) }, detail: `${key} ${current.band}%` });
      }
    }
  }
  if (before.token !== undefined && after.token?.expiring && !(before.token.notified && before.token.expiresAt === after.token.expiresAt)) {
    out.push({ kind: "token_expiring", after: { expiresAt: after.token.expiresAt, ...(after.token.renewalState ? { renewalState: after.token.renewalState } : {}) }, ...(after.token.renewalState ? { detail: after.token.renewalState } : {}) });
  }
  return out;
}
