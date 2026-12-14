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
} as const;

export type ManagementPath = (typeof MANAGEMENT_PATHS)[keyof typeof MANAGEMENT_PATHS];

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
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export async function managementFetch(request: ManagementRequest): Promise<Response> {
  const doFetch = request.fetch ?? fetch;
  const headers: Record<string, string> = { authorization: `Bearer ${request.managementKey}` };
  if (request.body !== undefined) headers["content-type"] = "application/json";
  return doFetch(managementUrl(request.baseUrl, request.path, request.query), {
    method: request.method ?? "GET",
    headers,
    ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
    signal: AbortSignal.timeout(request.timeoutMs ?? 8_000),
  });
}
