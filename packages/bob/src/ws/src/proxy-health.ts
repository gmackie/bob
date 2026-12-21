/**
 * Inference-proxy telemetry: fold CLIProxyAPI's management responses into the
 * redacted wire shapes that ride inside the host snapshot heartbeat.
 *
 * The proxy holds the subscription accounts that serve production inference.
 * Its management API reports per-account state (active / error / disabled,
 * cooldowns with a retry time, recent request buckets). This module turns that
 * into `ProxyAccountWire` rows and derives the per-provider status the
 * existing agent lights already understand, so a provider with every account
 * cooling down reads as rate-limited and one with no serviceable account reads
 * as sign-in-required — the same remedies, now from the right source.
 *
 * Shared by the runner (which polls) and the UI (which renders), so the two
 * cannot disagree about what a cooldown means.
 */

import { parseQuotaMeters, type ManagementQuota } from "./budget-meters";
import type {
  ProviderHealthWire,
  ProxyAccountWire,
  ProxyCooldownWire,
  ProxyPlanWire,
  ProxyRequestBucketWire,
  ProxyRoutingFieldsWire,
  ProxyTokenStateWire,
  ProxyUsageWire,
} from "./protocol";

/** The subset of a management `auth-files` entry that Bob reads. */
export interface ManagementAuthFile {
  id?: string;
  name?: string;
  auth_index?: string;
  provider?: string;
  type?: string;
  status?: string;
  status_message?: string;
  disabled?: boolean;
  unavailable?: boolean;
  email?: string;
  label?: string;
  success?: number;
  failed?: number;
  last_refresh?: string;
  cooldowns?: Array<{
    scope?: string;
    model_key?: string;
    reason?: string;
    retry_at?: string;
    remaining_seconds?: number;
    backoff_level?: number;
    http_status?: number;
  }> | null;
  recent_requests?: Array<{ time?: string; success?: number; failed?: number }> | null;
  /** Latest rate-limit headers the proxy captured for this account (BOB-76). */
  quota?: ManagementQuota | null;
  model_quotas?: Record<string, ManagementQuota> | null;
  // Token lifecycle (v8). Times and states only; the proxy never lists tokens here.
  access_token_expires_at?: string;
  next_refresh_after?: string;
  renewal_state?: string;
  recovery_stage?: string;
  requires_sign_in?: boolean;
  quota_blocked?: boolean;
  refresh_error?: { code?: string; message?: string; http_status?: number } | null;
  last_inference_verified_at?: string;
  last_renewal_verified_at?: string;
  // Plan facts.
  organization_type?: string;
  rate_limit_tier?: string;
  account_type?: string;
  id_token?: {
    plan_type?: string;
    chatgpt_subscription_active_start?: string | number;
    chatgpt_subscription_active_until?: string | number;
  } | null;
  // Routing fields (contract §3; prefix onwards from the fork only).
  priority?: number;
  weight?: number;
  note?: string;
  prefix?: string | null;
  excluded_models?: string[] | null;
  disable_cooling?: boolean;
  proxy_url_set?: boolean;
  header_names?: string[] | null;
  in_flight?: number;
  client_pools?: string[] | null;
}

export interface FoldProxyAccountsOptions {
  /**
   * Redacts free text from the proxy (a refresh error's message) before it
   * reaches the wire. Without it such text is dropped, not passed through.
   */
  redact?: (text: string) => string;
}

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * Bob provider id → the proxy's sign-in provider name (`/v8/management/oauth/auth-url`).
 * Only these providers can be signed in from Bob; the runner refuses anything else.
 */
export const PROXY_SIGN_IN_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  claude: "claude",
  codex: "codex",
  grok: "xai",
  kimi: "kimi",
});

export function canSignInProvider(provider: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROXY_SIGN_IN_PROVIDERS, provider);
}

/** The proxy's provider names → Bob's provider ids. Unknown names pass through. */
const PROVIDER_ALIASES: Record<string, ProxyAccountWire["provider"]> = {
  claude: "claude",
  anthropic: "claude",
  codex: "codex",
  openai: "codex",
  xai: "grok",
  grok: "grok",
  kimi: "kimi",
  gemini: "gemini",
};

/** A proxy provider or model-owner name as Bob's provider id; unknown names pass through, lowercased. */
export function normalizeProxyProvider(name: string): string {
  const key = name.trim().toLowerCase();
  return PROVIDER_ALIASES[key] ?? key;
}

/**
 * First character plus the domain: enough to tell two accounts apart in a
 * list, not enough to reconstruct the address. The raw email never reaches
 * the wire.
 */
export function maskAccountLabel(email: string | undefined, fallback = "account"): string {
  const text = email?.trim() ?? "";
  const at = text.indexOf("@");
  if (at <= 0) return fallback;
  return `${text[0]}…@${text.slice(at + 1)}`;
}

function toMillis(value: string | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(value);
}

function sumRecent(
  buckets: ManagementAuthFile["recent_requests"],
  now: Date,
): { success: number; failed: number } {
  const cutoff = now.getTime() - DAY_MS;
  let success = 0;
  let failed = 0;
  for (const bucket of buckets ?? []) {
    const at = toMillis(bucket?.time);
    if (!Number.isFinite(at) || at < cutoff || at > now.getTime()) continue;
    success += Number(bucket?.success ?? 0) || 0;
    failed += Number(bucket?.failed ?? 0) || 0;
  }
  return { success, failed };
}

function activeCooldown(
  cooldowns: ManagementAuthFile["cooldowns"],
  now: Date,
): { retryAt: string; reason?: string } | undefined {
  let latest: { retryAt: string; reason?: string; at: number } | undefined;
  for (const cooldown of cooldowns ?? []) {
    const at = toMillis(cooldown?.retry_at);
    if (!Number.isFinite(at) || at <= now.getTime()) continue;
    if (!latest || at > latest.at) {
      latest = { retryAt: new Date(at).toISOString(), reason: cooldown?.reason || undefined, at };
    }
  }
  return latest ? { retryAt: latest.retryAt, reason: latest.reason } : undefined;
}

const MAX_LIST = 200;
const isoTime = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Seconds or milliseconds since the epoch.
    return new Date(value < 1e12 ? value * 1_000 : value).toISOString();
  }
  if (typeof value !== "string" || !value) return undefined;
  const at = Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
};
const label = (value: unknown, max = 80): string | undefined =>
  typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : undefined;
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const counter = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

function recentBuckets(buckets: ManagementAuthFile["recent_requests"]): ProxyRequestBucketWire[] {
  const out: ProxyRequestBucketWire[] = [];
  for (const bucket of buckets ?? []) {
    const at = isoTime(bucket?.time);
    if (!at) continue;
    out.push({ at, success: counter(bucket?.success), failed: counter(bucket?.failed) });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_LIST);
}

function allCooldowns(cooldowns: ManagementAuthFile["cooldowns"], now: Date): ProxyCooldownWire[] {
  const out: ProxyCooldownWire[] = [];
  for (const cooldown of cooldowns ?? []) {
    const retryAt = isoTime(cooldown?.retry_at);
    if (!retryAt || Date.parse(retryAt) <= now.getTime()) continue;
    const model = label(cooldown?.model_key, 200);
    const reason = label(cooldown?.reason, 120);
    const backoffLevel = finite(cooldown?.backoff_level);
    const httpStatus = finite(cooldown?.http_status);
    out.push({
      scope: label(cooldown?.scope, 40) ?? (model ? "model" : "credential"),
      ...(model ? { model } : {}),
      ...(reason ? { reason } : {}),
      retryAt,
      ...(backoffLevel !== undefined ? { backoffLevel } : {}),
      ...(httpStatus ? { httpStatus } : {}),
    });
  }
  return out.slice(0, MAX_LIST);
}

function tokenState(entry: ManagementAuthFile, options: FoldProxyAccountsOptions): ProxyTokenStateWire | undefined {
  const token: ProxyTokenStateWire = {};
  const expiresAt = isoTime(entry.access_token_expires_at);
  const nextRefreshAt = isoTime(entry.next_refresh_after);
  const renewalState = label(entry.renewal_state, 40);
  const recoveryStage = label(entry.recovery_stage, 40);
  const inferenceVerifiedAt = isoTime(entry.last_inference_verified_at);
  const renewalVerifiedAt = isoTime(entry.last_renewal_verified_at);
  if (expiresAt) token.expiresAt = expiresAt;
  if (nextRefreshAt) token.nextRefreshAt = nextRefreshAt;
  if (renewalState) token.renewalState = renewalState;
  if (recoveryStage) token.recoveryStage = recoveryStage;
  if (typeof entry.requires_sign_in === "boolean") token.requiresSignIn = entry.requires_sign_in;
  if (typeof entry.quota_blocked === "boolean") token.quotaBlocked = entry.quota_blocked;
  if (inferenceVerifiedAt) token.inferenceVerifiedAt = inferenceVerifiedAt;
  if (renewalVerifiedAt) token.renewalVerifiedAt = renewalVerifiedAt;
  const error = entry.refresh_error;
  if (error && typeof error === "object") {
    const code = label(error.code, 80);
    const httpStatus = finite(error.http_status);
    const raw = typeof error.message === "string" ? error.message.trim() : "";
    const message = raw && options.redact ? options.redact(raw).slice(0, 300) : undefined;
    token.refreshError = { ...(code ? { code } : {}), ...(httpStatus ? { httpStatus } : {}), ...(message ? { message } : {}) };
  }
  return Object.keys(token).length > 0 ? token : undefined;
}

function planOf(entry: ManagementAuthFile): ProxyPlanWire | undefined {
  const plan: ProxyPlanWire = {};
  const claims = entry.id_token && typeof entry.id_token === "object" ? entry.id_token : undefined;
  const planType = label(claims?.plan_type, 40);
  const organizationType = label(entry.organization_type, 60);
  const rateLimitTier = label(entry.rate_limit_tier, 60);
  const accountType = label(entry.account_type, 60);
  const start = isoTime(claims?.chatgpt_subscription_active_start);
  const until = isoTime(claims?.chatgpt_subscription_active_until);
  if (planType) plan.planType = planType;
  if (organizationType) plan.organizationType = organizationType;
  if (rateLimitTier) plan.rateLimitTier = rateLimitTier;
  if (accountType) plan.accountType = accountType;
  if (start) plan.subscriptionActiveStart = start;
  if (until) plan.subscriptionActiveUntil = until;
  return Object.keys(plan).length > 0 ? plan : undefined;
}

const stringList = (value: unknown, max = 200): string[] | undefined =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= max).slice(0, MAX_LIST) : undefined;

function routingOf(entry: ManagementAuthFile): ProxyRoutingFieldsWire | undefined {
  const routing: ProxyRoutingFieldsWire = {};
  const priority = finite(entry.priority);
  const weight = finite(entry.weight);
  const note = typeof entry.note === "string" && entry.note.length <= 500 ? entry.note : undefined;
  if (priority !== undefined) routing.priority = priority;
  if (weight !== undefined) routing.weight = weight;
  if (note) routing.note = note;
  if (entry.prefix === null || (typeof entry.prefix === "string" && entry.prefix.length <= 80)) routing.prefix = entry.prefix;
  const excluded = stringList(entry.excluded_models);
  if (excluded) routing.excludedModels = excluded;
  if (typeof entry.disable_cooling === "boolean") routing.disableCooling = entry.disable_cooling;
  if (typeof entry.proxy_url_set === "boolean") routing.proxyUrlSet = entry.proxy_url_set;
  // Header names only; a value-shaped entry ("X-Key: abc") is dropped.
  const headerNames = stringList(entry.header_names, 100)?.filter((name) => /^[A-Za-z0-9-]+$/.test(name));
  if (headerNames) routing.headerNames = headerNames;
  const pools = stringList(entry.client_pools, 40);
  if (pools) routing.clientPools = pools;
  return Object.keys(routing).length > 0 ? routing : undefined;
}

function foldOne(entry: ManagementAuthFile, now: Date, options: FoldProxyAccountsOptions = {}): ProxyAccountWire | undefined {
  const id = typeof entry.id === "string" && entry.id ? entry.id : entry.name;
  if (!id) return undefined;
  const rawProvider = (entry.provider || entry.type || "").toLowerCase();
  if (!rawProvider) return undefined;
  const provider = PROVIDER_ALIASES[rawProvider] ?? (rawProvider as ProxyAccountWire["provider"]);

  const cooldown = activeCooldown(entry.cooldowns, now);
  let status: ProxyAccountWire["status"];
  let detail: string | undefined;
  if (entry.disabled === true || entry.status === "disabled") {
    status = "disabled";
  } else if (entry.unavailable === true || entry.status === "error" || entry.status === "expired") {
    status = "error";
    detail = entry.status_message?.trim() || undefined;
  } else if (cooldown) {
    status = "cooldown";
  } else {
    status = "ready";
  }

  const recent = recentBuckets(entry.recent_requests);
  const cooldowns = allCooldowns(entry.cooldowns, now);
  const token = tokenState(entry, options);
  const plan = planOf(entry);
  const routing = routingOf(entry);
  const inFlight = finite(entry.in_flight);
  const lastRefresh = toMillis(entry.last_refresh);
  const meters = parseQuotaMeters(provider, entry.quota);
  const modelMeters: Record<string, ReturnType<typeof parseQuotaMeters>> = {};
  for (const [model, quota] of Object.entries(entry.model_quotas ?? {})) {
    const parsed = parseQuotaMeters(provider, quota);
    if (parsed.length > 0) modelMeters[model] = parsed;
  }
  return {
    id,
    provider,
    label: maskAccountLabel(entry.email, entry.label?.trim() || id),
    status,
    ...(cooldown ? { cooldownUntil: cooldown.retryAt, ...(cooldown.reason ? { cooldownReason: cooldown.reason } : {}) } : {}),
    ...(detail ? { detail } : {}),
    ...(Number.isFinite(lastRefresh) ? { lastRefreshAt: new Date(lastRefresh).toISOString() } : {}),
    requests24h: sumRecent(entry.recent_requests, now),
    ...(entry.name || entry.auth_index
      ? { ref: { ...(entry.name ? { name: entry.name } : {}), ...(entry.auth_index ? { authIndex: entry.auth_index } : {}) } }
      : {}),
    ...(meters.length > 0 ? { meters } : {}),
    ...(Object.keys(modelMeters).length > 0 ? { modelMeters } : {}),
    ...(recent.length > 0 ? { recentRequests: recent } : {}),
    ...(entry.success !== undefined || entry.failed !== undefined ? { totals: { success: counter(entry.success), failed: counter(entry.failed) } } : {}),
    ...(cooldowns.length > 0 ? { cooldowns } : {}),
    ...(token ? { token } : {}),
    ...(plan ? { plan } : {}),
    ...(routing ? { routing } : {}),
    ...(inFlight !== undefined && inFlight >= 0 ? { inFlight: Math.round(inFlight) } : {}),
  };
}

/** One malformed entry must not blank the whole panel; it is skipped. */
export function foldProxyAccounts(entries: ManagementAuthFile[], now = new Date(), options: FoldProxyAccountsOptions = {}): ProxyAccountWire[] {
  const folded: ProxyAccountWire[] = [];
  for (const entry of entries ?? []) {
    try {
      const account = foldOne(entry, now, options);
      if (account) folded.push(account);
    } catch {
      // skip
    }
  }
  return folded;
}

/**
 * The provider-level status the agent lights render, from the proxy's account
 * states. Any ready account → ready. Every account cooling → rate_limited
 * (temporary; wait). Nothing serviceable → unauthenticated (sign in on the
 * proxy). Only the provider asked about is considered.
 */
export function deriveProviderStatusFromProxy(
  provider: string,
  accounts: readonly ProxyAccountWire[],
): ProviderHealthWire["status"] {
  const mine = accounts.filter((account) => account.provider === provider);
  if (mine.some((account) => account.status === "ready")) return "ready";
  if (mine.length > 0 && mine.every((account) => account.status === "cooldown")) return "rate_limited";
  return "unauthenticated";
}

export function summarizeProxyUsage(accounts: readonly ProxyAccountWire[]): ProxyUsageWire {
  const total = { success: 0, failed: 0 };
  const byProvider: ProxyUsageWire["byProvider"] = {};
  for (const account of accounts) {
    total.success += account.requests24h.success;
    total.failed += account.requests24h.failed;
    const bucket = (byProvider[account.provider] ??= { success: 0, failed: 0 });
    bucket.success += account.requests24h.success;
    bucket.failed += account.requests24h.failed;
  }
  return { total, byProvider };
}
