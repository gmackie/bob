/**
 * The one place the runner talks to CLIProxyAPI's management API.
 *
 * Every management call Bob makes goes through here, against `/v8/management`
 * only. Upstream retires the v0 management API on 2027-01-01, and v8 registers the
 * same handlers for everything Bob reads (credentials, refresh, status, usage
 * queue), so there is no v0 fallback: a proxy without v8 is reported as too
 * old, not silently served from a route that is about to disappear.
 * `scripts/verify-proxy-management-v8.test.mjs` keeps v0 paths out of source.
 *
 * The management key is held by the caller and passed per request. It is sent
 * as a bearer token and never appears in a returned value or error.
 */

export const MANAGEMENT_PREFIX = "/v8/management";

/** v8 paths, relative to {@link MANAGEMENT_PREFIX}. */
export const MANAGEMENT_PATHS = {
  credentials: "/credentials",
  credentialsRefresh: "/credentials/refresh",
  credentialsStatus: "/credentials/status",
  /** Newer proxies only; older ones answer 404. */
  credentialsVerify: "/credentials/verify",
  cooldownReset: "/routing/cooldown/reset",
  oauthAuthUrl: "/oauth/auth-url",
  oauthStatus: "/oauth/status",
  oauthCallback: "/oauth/callback",
  oauthSession: "/oauth/session",
  usageQueue: "/observability/usage/queue",
  /** Newer proxies only. Counts, never request contents. */
  inFlight: "/observability/requests/in-flight",
  logs: "/observability/logs",
  errorLogs: "/observability/logs/errors",
  /** The proxy asks GitHub; poll it rarely. */
  latestVersion: "/server/latest-version",
  /** Routing fields only: priority, weight, note, excluded_models, disable_cooling. */
  credentialsFields: "/credentials/fields",
  credentialsModels: "/credentials/models",
  /** Fork route (provider-accounts contract §2); ETag + If-Match. */
  clientPools: "/routing/client-pools",
  sessionAffinity: "/routing/session-affinity",
  /** Fork routes (contract §4); 404/503 until the fork is deployed. */
  quotaHistory: "/usage-insights/quotas",
  creditHistory: "/usage-insights/credits",
  /**
   * Sends an account's token to the URL in the body. Only
   * {@link codexResetCreditCall} builds a body for it, from
   * {@link CODEX_RESET_CREDIT_ENDPOINTS}; nothing else may call it.
   */
  apiCall: "/requests/api-call",
} as const;

export type ManagementPath = (typeof MANAGEMENT_PATHS)[keyof typeof MANAGEMENT_PATHS];

/**
 * The proxy-wide routing settings Bob may read and write, by field name. The
 * config paths live here and nowhere else: the relay carries a field name, and
 * a name outside this map has no path.
 */
export const ROUTING_CONFIG_PATHS = Object.freeze({
  strategy: "/config/routing/strategy",
  sessionAffinity: "/config/routing/session-affinity",
  sessionAffinityTtl: "/config/routing/session-affinity-ttl",
} as const);
export type RoutingConfigField = keyof typeof ROUTING_CONFIG_PATHS;

/**
 * Where to read the config's ETag when every routing field is unset: an unset
 * field answers 404 without one, and the ETag (a hash of the whole config
 * file) is the same on every path. Only the header is used; the section's
 * body (which lists client-pool fingerprints) is dropped on the runner.
 */
export const ROUTING_ETAG_PATHS = Object.freeze(["/config/routing", "/config"] as const);

export function routingConfigPath(field: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(ROUTING_CONFIG_PATHS, field)
    ? ROUTING_CONFIG_PATHS[field as RoutingConfigField]
    : undefined;
}

/**
 * The only two upstream URLs Bob ever asks the proxy's api-call route to reach,
 * with the account's token substituted by the proxy: list a Codex account's
 * rate-limit reset credits, and redeem one. Written here, never received.
 */
export const CODEX_RESET_CREDIT_ENDPOINTS = Object.freeze({
  list: Object.freeze({ method: "GET", url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits" } as const),
  redeem: Object.freeze({ method: "POST", url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume" } as const),
});
export type CodexResetCreditEndpoint = keyof typeof CODEX_RESET_CREDIT_ENDPOINTS;

// What the Codex CLI sends; the proxy replaces $TOKEN$ with the account's own token.
const CODEX_HEADERS = Object.freeze({
  Authorization: "Bearer $TOKEN$",
  "Content-Type": "application/json",
  Accept: "application/json",
  "OpenAI-Beta": "codex-1",
  Originator: "Codex Desktop",
  "User-Agent": "codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)",
});
const CHATGPT_ACCOUNT_ID = /^[A-Za-z0-9-]{1,80}$/;

/**
 * The api-call body for one of the two fixed Codex endpoints. Takes the
 * endpoint's name, never a URL; an unknown name throws.
 */
export function codexResetCreditCall(
  endpoint: CodexResetCreditEndpoint,
  input: { authIndex: string; chatgptAccountId?: string; redeemRequestId?: string },
): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(CODEX_RESET_CREDIT_ENDPOINTS, endpoint)) {
    throw new Error(`unknown reset-credit endpoint ${String(endpoint)}`);
  }
  const fixed = CODEX_RESET_CREDIT_ENDPOINTS[endpoint];
  const header: Record<string, string> = { ...CODEX_HEADERS };
  if (input.chatgptAccountId && CHATGPT_ACCOUNT_ID.test(input.chatgptAccountId)) header["Chatgpt-Account-Id"] = input.chatgptAccountId;
  return {
    auth_index: input.authIndex,
    method: fixed.method,
    url: fixed.url,
    header,
    ...(endpoint === "redeem" ? { data: JSON.stringify({ redeem_request_id: input.redeemRequestId ?? crypto.randomUUID() }) } : {}),
  };
}

type Query = Record<string, string | number | boolean | undefined>;

export function managementUrl(baseUrl: string, path: string, query?: Query): string {
  const base = baseUrl.replace(/\/+$/, "");
  const url = `${base}${MANAGEMENT_PREFIX}${path.startsWith("/") ? path : `/${path}`}`;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) params.set(key, String(value));
  }
  const search = params.toString();
  return search ? `${url}?${search}` : url;
}

/**
 * What an HTTP status from the management API means to an operator. A 404 on a
 * v8 route is the one Bob cannot fix from its side: the proxy is too old.
 */
export function describeManagementStatus(status: number, feature?: string): string {
  if (status === 404) {
    return feature
      ? `this proxy version cannot ${feature} (HTTP 404); upgrade CLIProxyAPI`
      : "the proxy predates the v8 management API (HTTP 404); upgrade CLIProxyAPI";
  }
  if (status === 401 || status === 403) return `the proxy rejected the management key (HTTP ${status})`;
  return `management API answered HTTP ${status}`;
}

export interface ManagementRequest {
  baseUrl: string;
  managementKey: string;
  method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Query;
  body?: unknown;
  /** Sent as If-Match: every config and pool write carries the ETag it read. */
  ifMatch?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export async function managementFetch(request: ManagementRequest): Promise<Response> {
  const doFetch = request.fetch ?? fetch;
  const headers: Record<string, string> = { authorization: `Bearer ${request.managementKey}` };
  if (request.body !== undefined) headers["content-type"] = "application/json";
  if (request.ifMatch) headers["if-match"] = request.ifMatch;
  return doFetch(managementUrl(request.baseUrl, request.path, request.query), {
    method: request.method ?? "GET",
    headers,
    ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
    signal: AbortSignal.timeout(request.timeoutMs ?? 8_000),
  });
}
