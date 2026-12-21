/**
 * Owner-only management of the inference proxy beyond the per-account buttons:
 * routing fields, client pools, proxy-wide routing, session bindings, quota and
 * credit history, and Codex reset credits.
 *
 * The relay carries an action name and typed parameters, never a URL or a
 * config path. The runner owns the one management call each action maps to
 * (apps/ooda-runner/src/proxy-management.ts), so a forged or buggy frame can
 * at worst pick another allowlisted action. Answers go back to the one request
 * that asked, like proxy logs, and are never broadcast.
 *
 * Every parser here rebuilds its value from known fields only: whatever else a
 * caller sends is dropped, never forwarded. Shared by the API (input check),
 * the gateway (second check) and the runner (last check before the proxy).
 * Field names follow docs/plans/2026-12-20-provider-accounts-contract.txt.
 */

export const PROXY_MANAGE_ACTIONS = [
  "credential_fields_set",
  "credential_models",
  "client_pools_get",
  "client_pools_set",
  "routing_get",
  "routing_set",
  "session_affinity_release",
  "quota_history",
  "credit_history",
  "reset_credits_list",
  "reset_credit_redeem",
] as const;
export type ProxyManageAction = (typeof PROXY_MANAGE_ACTIONS)[number];

/** Actions that change something on the proxy; each one writes an account event. */
export const PROXY_MANAGE_MUTATIONS: ReadonlySet<ProxyManageAction> = new Set([
  "credential_fields_set",
  "client_pools_set",
  "routing_set",
  "session_affinity_release",
  "reset_credit_redeem",
]);

/** Actions addressed to one account (the ProxyAccountWire id from the last heartbeat). */
export const PROXY_MANAGE_ACCOUNT_ACTIONS: ReadonlySet<ProxyManageAction> = new Set([
  "credential_fields_set",
  "credential_models",
  "session_affinity_release",
  "reset_credits_list",
  "reset_credit_redeem",
]);

export function isProxyManageAction(value: unknown): value is ProxyManageAction {
  return typeof value === "string" && (PROXY_MANAGE_ACTIONS as readonly string[]).includes(value);
}

/** The routing fields Bob may change. Bob never sends prefix, proxy URL or headers. */
export interface ProxyCredentialFieldsPatch {
  /** null removes the override. */
  priority?: number | null;
  weight?: number | null;
  note?: string | null;
  excludedModels?: string[] | null;
  disableCooling?: boolean | null;
}

export interface ProxyClientPool {
  name: string;
  /** SHA-256 fingerprints (64 lowercase hex) of client keys, or exactly ["*"]. */
  clients: string[];
  fallback: "any" | "deny";
  /** Provider → the auth_index values this pool may use. An empty list means none (then the fallback applies). */
  providers: Record<string, string[]>;
}

/** Proxy-wide routing settings Bob may change, by name; the runner maps each to its config path. */
export const PROXY_ROUTING_FIELDS = ["strategy", "sessionAffinity", "sessionAffinityTtl"] as const;
export type ProxyRoutingField = (typeof PROXY_ROUTING_FIELDS)[number];
export const PROXY_ROUTING_STRATEGIES = ["round-robin", "weighted-round-robin", "fill-first"] as const;

export type ProxyRoutingChange =
  | { field: "strategy"; value: (typeof PROXY_ROUTING_STRATEGIES)[number] }
  | { field: "sessionAffinity"; value: boolean }
  | { field: "sessionAffinityTtl"; value: string };

export interface ProxyManageParams {
  /** credential_fields_set */
  fields?: ProxyCredentialFieldsPatch;
  /** client_pools_set */
  pools?: ProxyClientPool[];
  /** client_pools_set, routing_set: the ETag the caller read; required for writes. */
  etag?: string;
  /** routing_set */
  routing?: ProxyRoutingChange;
  /** quota_history: RFC3339. */
  since?: string;
  /** quota_history, credit_history */
  authIndex?: string;
  cursor?: string;
  limit?: number;
}

export interface ProxyQuotaObservationWire {
  /** null when the proxy's poller could not map the account to a credential; shown as "unmapped". */
  authIndex: string | null;
  /** Bob provider id (xai → grok). */
  provider: string;
  pool: string;
  observedAt: string;
  usedPercent: number | null;
  resetsAt: string | null;
  periodSeconds: number | null;
  scope?: string;
}

export interface ProxyQuotaPageWire {
  observations: ProxyQuotaObservationWire[];
  nextCursor: string | null;
  unmapped: number;
}

export interface ProxyCreditObservationWire {
  authIndex: string | null;
  provider: string;
  credit: string;
  status: string;
  supported: boolean;
  applicable: boolean | null;
  expiresAt: string | null;
  observedAt: string;
}

export interface ProxyResetCreditWire {
  id: string;
  status: string;
  grantedAt?: string;
  expiresAt: string;
}

export interface ProxyClientPoolStats {
  restricted: number;
  fallback: number;
  denied: number;
  lastFallbackAt: string | null;
  lastDeniedAt: string | null;
}

export interface ProxyClientPoolsWire {
  pools: ProxyClientPool[];
  clientKeyCount: number | null;
  knownFingerprints: string[];
  stats: Record<string, Record<string, ProxyClientPoolStats>>;
}

export interface ProxyRoutingWire {
  strategy: string | null;
  sessionAffinity: boolean | null;
  sessionAffinityTtl: string | null;
}

export interface ProxyModelWire {
  id: string;
  displayName?: string;
  ownedBy?: string;
  type?: string;
}

/** What each action answers with; absent for plain mutations. */
export type ProxyManageData =
  | { kind: "models"; models: ProxyModelWire[] }
  | ({ kind: "client_pools" } & ProxyClientPoolsWire)
  | ({ kind: "routing" } & ProxyRoutingWire)
  | { kind: "session_affinity"; removed: number | null }
  | ({ kind: "quota_history" } & ProxyQuotaPageWire)
  | { kind: "credit_history"; credits: ProxyCreditObservationWire[] }
  | { kind: "reset_credits"; availableCount: number | null; applicableAvailableCount: number | null; credits: ProxyResetCreditWire[] }
  | { kind: "reset_credit_redeemed"; status: number };

// ---------------------------------------------------------------------------
// Parsing. Everything is rebuilt from known fields; unknown fields are dropped.
// ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const has = (record: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(record, key);

export const AUTH_INDEX_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const POOL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** Go duration strings the proxy accepts for the binding time-to-live, e.g. 30m, 1h, 2h30m. */
const DURATION_PATTERN = /^(?=.)(?:\d{1,3}h)?(?:\d{1,4}m)?(?:\d{1,6}s)?$/;
const ETAG_PATTERN = /^(?:W\/)?"[^"\s]{1,200}"$|^[A-Za-z0-9._:-]{1,200}$/;
const CURSOR_PATTERN = /^[\x21-\x7e]{1,512}$/;

export const MAX_CLIENT_POOLS = 32;
export const MAX_QUOTA_PAGE = 5_000;

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** RFC3339 or unix seconds → RFC3339 (UTC); undefined when it is neither. */
export function normalizeSince(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return new Date(value * 1_000).toISOString();
  if (typeof value !== "string" || value.length > 64) return undefined;
  if (/^\d{1,12}$/.test(value)) return new Date(Number(value) * 1_000).toISOString();
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

export function parseCredentialFieldsPatch(raw: unknown): Parsed<ProxyCredentialFieldsPatch> {
  if (!isRecord(raw)) return fail("fields must be an object");
  const out: ProxyCredentialFieldsPatch = {};
  if (has(raw, "priority")) {
    const v = raw.priority;
    if (v !== null && !(typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= 1_000_000)) return fail("priority must be an integer or null");
    out.priority = v as number | null;
  }
  if (has(raw, "weight")) {
    const v = raw.weight;
    if (v !== null && !(typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1_000_000)) return fail("weight must be a non-negative number or null");
    out.weight = v as number | null;
  }
  if (has(raw, "note")) {
    const v = raw.note;
    if (v !== null && !(typeof v === "string" && v.length <= 500 && !/[\u0000-\u0008\u000b-\u001f]/.test(v))) return fail("note must be text of at most 500 characters or null");
    out.note = v as string | null;
  }
  if (has(raw, "excludedModels")) {
    const v = raw.excludedModels;
    if (v !== null) {
      if (!Array.isArray(v) || v.length > 500 || !v.every((m) => typeof m === "string" && MODEL_PATTERN.test(m))) {
        return fail("excludedModels must be a list of model ids or null");
      }
      out.excludedModels = [...new Set(v as string[])];
    } else {
      out.excludedModels = null;
    }
  }
  if (has(raw, "disableCooling")) {
    const v = raw.disableCooling;
    if (v !== null && typeof v !== "boolean") return fail("disableCooling must be true, false or null");
    out.disableCooling = v as boolean | null;
  }
  if (Object.keys(out).length === 0) return fail("no fields to change");
  return { ok: true, value: out };
}

export function parseClientPools(raw: unknown): Parsed<ProxyClientPool[]> {
  if (!Array.isArray(raw)) return fail("pools must be a list");
  if (raw.length > MAX_CLIENT_POOLS) return fail(`at most ${MAX_CLIENT_POOLS} pools`);
  const pools: ProxyClientPool[] = [];
  const names = new Set<string>();
  const seen = new Set<string>();
  let wildcard = 0;
  for (const entry of raw) {
    if (!isRecord(entry)) return fail("each pool must be an object");
    const name = entry.name;
    if (typeof name !== "string" || !POOL_NAME_PATTERN.test(name)) return fail("pool names are lowercase letters, digits and dashes");
    if (names.has(name)) return fail(`duplicate pool name ${name}`);
    names.add(name);
    const clients = entry.clients;
    if (!Array.isArray(clients) || clients.length === 0 || clients.length > 64) return fail(`pool ${name} needs at least one client`);
    if (clients.length === 1 && clients[0] === "*") {
      wildcard += 1;
    } else {
      for (const client of clients) {
        if (typeof client !== "string" || !FINGERPRINT_PATTERN.test(client)) return fail(`pool ${name}: clients are SHA-256 fingerprints or exactly ["*"]`);
        if (seen.has(client)) return fail(`a client fingerprint may be in one pool only`);
        seen.add(client);
      }
    }
    const fallback = entry.fallback === undefined ? "any" : entry.fallback;
    if (fallback !== "any" && fallback !== "deny") return fail(`pool ${name}: fallback is any or deny`);
    if (!isRecord(entry.providers)) return fail(`pool ${name}: providers must be an object`);
    const providers: Record<string, string[]> = {};
    const providerEntries = Object.entries(entry.providers);
    if (providerEntries.length > 32) return fail(`pool ${name}: too many providers`);
    for (const [provider, list] of providerEntries) {
      if (!PROVIDER_PATTERN.test(provider)) return fail(`pool ${name}: bad provider name`);
      if (!Array.isArray(list) || list.length > 256 || !list.every((idx) => typeof idx === "string" && AUTH_INDEX_PATTERN.test(idx))) {
        return fail(`pool ${name}: ${provider} must list account indexes`);
      }
      providers[provider] = [...new Set(list as string[])];
    }
    pools.push({ name, clients: [...(clients as string[])], fallback, providers });
  }
  if (wildcard > 1) return fail('at most one pool may list ["*"]');
  return { ok: true, value: pools };
}

export function parseRoutingChange(raw: unknown): Parsed<ProxyRoutingChange> {
  if (!isRecord(raw)) return fail("routing must be an object");
  switch (raw.field) {
    case "strategy":
      return typeof raw.value === "string" && (PROXY_ROUTING_STRATEGIES as readonly string[]).includes(raw.value)
        ? { ok: true, value: { field: "strategy", value: raw.value as (typeof PROXY_ROUTING_STRATEGIES)[number] } }
        : fail(`strategy is one of ${PROXY_ROUTING_STRATEGIES.join(", ")}`);
    case "sessionAffinity":
      return typeof raw.value === "boolean" ? { ok: true, value: { field: "sessionAffinity", value: raw.value } } : fail("sessionAffinity is true or false");
    case "sessionAffinityTtl":
      return typeof raw.value === "string" && DURATION_PATTERN.test(raw.value)
        ? { ok: true, value: { field: "sessionAffinityTtl", value: raw.value } }
        : fail("sessionAffinityTtl is a duration such as 30m, 1h or 2h30m");
    default:
      return fail(`routing field is one of ${PROXY_ROUTING_FIELDS.join(", ")}`);
  }
}

/**
 * The parameters one action may carry, checked and rebuilt. Fields that do not
 * belong to the action are dropped; a missing required field is an error.
 */
export function parseProxyManageParams(action: ProxyManageAction, raw: unknown): Parsed<ProxyManageParams> {
  const input = isRecord(raw) ? raw : {};
  switch (action) {
    case "credential_fields_set": {
      const fields = parseCredentialFieldsPatch(input.fields);
      return fields.ok ? { ok: true, value: { fields: fields.value } } : fields;
    }
    case "client_pools_set": {
      const pools = parseClientPools(input.pools);
      if (!pools.ok) return pools;
      if (typeof input.etag !== "string" || !ETAG_PATTERN.test(input.etag)) return fail("etag is required: read the pools first");
      return { ok: true, value: { pools: pools.value, etag: input.etag } };
    }
    case "routing_set": {
      const routing = parseRoutingChange(input.routing);
      if (!routing.ok) return routing;
      if (typeof input.etag !== "string" || !ETAG_PATTERN.test(input.etag)) return fail("etag is required: read the routing settings first");
      return { ok: true, value: { routing: routing.value, etag: input.etag } };
    }
    case "quota_history": {
      const since = normalizeSince(input.since);
      if (!since) return fail("since is required (RFC3339 or unix seconds)");
      const out: ProxyManageParams = { since };
      if (input.authIndex !== undefined) {
        if (typeof input.authIndex !== "string" || !AUTH_INDEX_PATTERN.test(input.authIndex)) return fail("bad authIndex");
        out.authIndex = input.authIndex;
      }
      if (input.cursor !== undefined) {
        if (typeof input.cursor !== "string" || !CURSOR_PATTERN.test(input.cursor)) return fail("bad cursor");
        out.cursor = input.cursor;
      }
      if (input.limit !== undefined) {
        if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_QUOTA_PAGE) return fail(`limit is 1..${MAX_QUOTA_PAGE}`);
        out.limit = input.limit;
      }
      return { ok: true, value: out };
    }
    case "credit_history": {
      if (input.authIndex === undefined) return { ok: true, value: {} };
      if (typeof input.authIndex !== "string" || !AUTH_INDEX_PATTERN.test(input.authIndex)) return fail("bad authIndex");
      return { ok: true, value: { authIndex: input.authIndex } };
    }
    default:
      return { ok: true, value: {} };
  }
}

// ---------------------------------------------------------------------------
// Proxy responses → wire shapes (runner side).
// ---------------------------------------------------------------------------

const PROVIDER_NAMES: Record<string, string> = { xai: "grok", openai: "codex", anthropic: "claude" };
const providerId = (value: unknown): string | undefined => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const key = value.trim().toLowerCase();
  return PROVIDER_NAMES[key] ?? key;
};
const isoOrNull = (value: unknown): string | null => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return new Date(value * 1_000).toISOString();
  if (typeof value !== "string" || !value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};
const numberOrNull = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const shortText = (value: unknown, max = 120): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

/** One page of `GET /usage-insights/quotas`. Malformed rows are dropped and counted as unmapped. */
export function parseQuotaPage(body: unknown): ProxyQuotaPageWire | undefined {
  if (!isRecord(body) || !Array.isArray(body.observations)) return undefined;
  let unmapped = typeof body.unmapped === "number" && Number.isFinite(body.unmapped) && body.unmapped >= 0 ? Math.round(body.unmapped) : 0;
  const observations: ProxyQuotaObservationWire[] = [];
  for (const row of body.observations) {
    if (!isRecord(row)) continue;
    const provider = providerId(row.provider);
    const pool = shortText(row.pool);
    const observedAt = isoOrNull(row.observed_at);
    if (!provider || !pool || !observedAt) continue;
    const authIndex = typeof row.auth_index === "string" && AUTH_INDEX_PATTERN.test(row.auth_index) ? row.auth_index : null;
    const used = numberOrNull(row.used_percent);
    const scope = shortText(row.scope);
    observations.push({
      authIndex,
      provider,
      pool,
      observedAt,
      usedPercent: used === null ? null : Math.min(100, Math.max(0, used)),
      resetsAt: isoOrNull(row.resets_at),
      periodSeconds: numberOrNull(row.period_seconds),
      ...(scope ? { scope } : {}),
    });
  }
  const nextCursor = typeof body.next_cursor === "string" && CURSOR_PATTERN.test(body.next_cursor) ? body.next_cursor : null;
  // The proxy counts rows whose account has no auth_index; a row that arrived without one is counted too.
  if (typeof body.unmapped !== "number") unmapped = observations.filter((o) => o.authIndex === null).length;
  return { observations, nextCursor, unmapped };
}

/** `GET /usage-insights/credits`. */
export function parseCreditHistory(body: unknown): ProxyCreditObservationWire[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.credits)) return undefined;
  const out: ProxyCreditObservationWire[] = [];
  for (const row of body.credits) {
    if (!isRecord(row)) continue;
    const provider = providerId(row.provider);
    const credit = shortText(row.credit, 200);
    const observedAt = isoOrNull(row.observed_at);
    if (!provider || !credit || !observedAt) continue;
    out.push({
      authIndex: typeof row.auth_index === "string" && AUTH_INDEX_PATTERN.test(row.auth_index) ? row.auth_index : null,
      provider,
      credit,
      status: shortText(row.status, 60) ?? "unknown",
      supported: row.supported === true,
      applicable: typeof row.applicable === "boolean" ? row.applicable : null,
      expiresAt: isoOrNull(row.expires_at),
      observedAt,
    });
  }
  return out;
}

/** `GET /routing/client-pools` (and the 200/412 bodies of PUT). */
export function parseClientPoolsDocument(body: unknown): ProxyClientPoolsWire | undefined {
  if (!isRecord(body) || !Array.isArray(body.client_pools)) return undefined;
  const pools: ProxyClientPool[] = [];
  for (const entry of body.client_pools) {
    if (!isRecord(entry) || typeof entry.name !== "string") continue;
    const clients = Array.isArray(entry.clients) ? entry.clients.filter((c): c is string => typeof c === "string" && (c === "*" || FINGERPRINT_PATTERN.test(c))) : [];
    const providers: Record<string, string[]> = {};
    if (isRecord(entry.providers)) {
      for (const [provider, list] of Object.entries(entry.providers)) {
        if (Array.isArray(list)) providers[provider] = list.filter((idx): idx is string => typeof idx === "string" && AUTH_INDEX_PATTERN.test(idx));
      }
    }
    pools.push({ name: entry.name.slice(0, 40), clients, fallback: entry.fallback === "deny" ? "deny" : "any", providers });
  }
  const knownFingerprints = Array.isArray(body.known_fingerprints)
    ? body.known_fingerprints.filter((f): f is string => typeof f === "string" && FINGERPRINT_PATTERN.test(f))
    : [];
  const stats: ProxyClientPoolsWire["stats"] = {};
  if (isRecord(body.stats)) {
    for (const [pool, byProvider] of Object.entries(body.stats)) {
      if (!isRecord(byProvider)) continue;
      const providers: Record<string, ProxyClientPoolStats> = {};
      for (const [provider, s] of Object.entries(byProvider)) {
        if (!isRecord(s)) continue;
        const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
        providers[provider] = {
          restricted: count(s.restricted),
          fallback: count(s.fallback),
          denied: count(s.denied),
          lastFallbackAt: isoOrNull(s.last_fallback_at),
          lastDeniedAt: isoOrNull(s.last_denied_at),
        };
      }
      stats[pool] = providers;
    }
  }
  return {
    pools,
    clientKeyCount: typeof body.client_key_count === "number" && Number.isFinite(body.client_key_count) ? body.client_key_count : null,
    knownFingerprints,
    stats,
  };
}

/** The pools as the proxy's PUT body expects them (contract §2). */
export function clientPoolsToProxy(pools: readonly ProxyClientPool[]): { client_pools: Array<Record<string, unknown>> } {
  return {
    client_pools: pools.map((pool) => ({ name: pool.name, clients: [...pool.clients], fallback: pool.fallback, providers: { ...pool.providers } })),
  };
}

/** `GET /credentials/models`. */
export function parseCredentialModels(body: unknown): ProxyModelWire[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.models)) return undefined;
  const out: ProxyModelWire[] = [];
  for (const entry of body.models.slice(0, 500)) {
    if (!isRecord(entry)) continue;
    const id = shortText(entry.id, 200);
    if (!id) continue;
    const displayName = shortText(entry.display_name, 200);
    const ownedBy = shortText(entry.owned_by, 80);
    const type = shortText(entry.type, 80);
    out.push({ id, ...(displayName ? { displayName } : {}), ...(ownedBy ? { ownedBy } : {}), ...(type ? { type } : {}) });
  }
  return out;
}

/** The Codex reset-credit list, as the upstream endpoint returns it inside the proxy's api-call answer. */
export function parseResetCredits(body: unknown): { availableCount: number | null; applicableAvailableCount: number | null; credits: ProxyResetCreditWire[] } | undefined {
  if (!isRecord(body)) return undefined;
  if (!("credits" in body) && !("available_count" in body) && !("applicable_available_count" in body)) return undefined;
  const credits: ProxyResetCreditWire[] = [];
  for (const entry of Array.isArray(body.credits) ? body.credits : []) {
    if (!isRecord(entry)) continue;
    const id = shortText(entry.id, 200);
    const status = shortText(entry.status, 60);
    const expiresAt = isoOrNull(entry.expires_at);
    if (!id || !status || !expiresAt) continue;
    const resetType = shortText(entry.reset_type, 80);
    if (resetType && resetType !== "codex_rate_limits") continue;
    const grantedAt = isoOrNull(entry.granted_at);
    credits.push({ id, status, expiresAt, ...(grantedAt ? { grantedAt } : {}) });
  }
  return {
    availableCount: numberOrNull(body.available_count),
    applicableAvailableCount: numberOrNull(body.applicable_available_count),
    credits,
  };
}
