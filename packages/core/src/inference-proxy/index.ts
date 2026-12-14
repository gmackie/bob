/**
 * Inference-proxy routing: shared infrastructure for everything that sends a
 * model request, whether through a provider CLI (Bob runs, OODA jobs) or over
 * HTTP (server-side inference). One resolver, so a probe, a run and an HTTP
 * call cannot disagree about whether a host is on the proxy.
 *
 * The proxy (CLIProxyAPI) holds the subscription accounts. A host is routed
 * through it by two variables, `CLIPROXY_BASE_URL` and `CLIPROXY_API_KEY`,
 * and steered by `BOB_PROVIDER_AUTH_MODE` (`proxy` | `subscription` |
 * `api_key`) with per-provider overrides `BOB_PROVIDER_AUTH_MODE_<PROVIDER>`.
 *
 * Lives in @gmacko/core rather than @bob/execution so OODA's kernel can route
 * its HTTP calls without importing Bob (see docs/architecture/product-boundary.md).
 */

export interface ProxyRoute {
  /** Origin of the proxy, no trailing slash. */
  baseUrl: string;
  /** Proxy API key; presented as a bearer token or x-api-key, never logged. */
  apiKey: string;
}

export type ProviderAuthPreference = "proxy" | "subscription" | "api_key";

export type EnvSource = Record<string, string | undefined>;

const PREFERENCES = new Set<ProviderAuthPreference>(["proxy", "subscription", "api_key"]);

/** The CLIs that honour a base URL. Grok's and Cursor's have no proxy transport. */
const PROXY_CLI_PROVIDERS = new Set(["claude", "codex", "openai"]);

function trimmed(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
}

/** Both halves are required: a URL without a key 401s, a key without a URL is ignored. */
export function resolveProxyRoute(source: EnvSource): ProxyRoute | undefined {
  const baseUrl = trimmed(source.CLIPROXY_BASE_URL)?.replace(/\/+$/, "");
  const apiKey = trimmed(source.CLIPROXY_API_KEY);
  if (!baseUrl || !apiKey) return undefined;
  return { baseUrl, apiKey };
}

/** Whether a provider's CLI can be pointed at the proxy. */
export function proxySupportsProvider(provider: string): boolean {
  return PROXY_CLI_PROVIDERS.has(provider);
}

export function parseAuthPreference(value: string | undefined): ProviderAuthPreference | undefined {
  const text = trimmed(value)?.toLowerCase();
  return text && PREFERENCES.has(text as ProviderAuthPreference) ? (text as ProviderAuthPreference) : undefined;
}

function perProviderPreference(provider: string, source: EnvSource): ProviderAuthPreference | undefined {
  return parseAuthPreference(source[`BOB_PROVIDER_AUTH_MODE_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`]);
}

/**
 * How a provider's CLI authenticates on this host. Most specific wins:
 * `BOB_PROVIDER_AUTH_MODE_<PROVIDER>`, then `BOB_PROVIDER_AUTH_MODE`, then
 * "proxy" when a route exists, else "subscription". Unrecognised values are
 * ignored rather than guessed at, and "proxy" is never returned for a provider
 * whose CLI the proxy cannot serve.
 */
export function resolveProviderAuthPreference(provider: string, source: EnvSource): ProviderAuthPreference {
  const fallback: ProviderAuthPreference = resolveProxyRoute(source) ? "proxy" : "subscription";
  const chosen = perProviderPreference(provider, source) ?? parseAuthPreference(source.BOB_PROVIDER_AUTH_MODE) ?? fallback;
  if (chosen === "proxy" && !proxySupportsProvider(provider)) return "subscription";
  return chosen;
}

/** Providers whose HTTP API goes through the proxy. */
export type HttpInferenceProvider = "claude" | "grok" | "openai";

/**
 * Routed through the proxy by default when a route exists: the proxy's Claude
 * and xAI subscription accounts serve every Claude and Grok model. OpenAI is
 * opt-in only (`BOB_PROVIDER_AUTH_MODE_OPENAI=proxy`): server-side callers ask
 * for API models such as gpt-4o-mini that a Codex subscription does not serve.
 */
const HTTP_PROXY_BY_DEFAULT = new Set<HttpInferenceProvider>(["claude", "grok"]);

/**
 * The proxy route for one HTTP model call, or undefined to call the vendor API
 * as before. A per-provider preference always wins; the host-wide preference
 * can turn proxying off but never turns on a provider that is opt-in only.
 *
 * Server-side inference may present its own key, `CLIPROXY_INFERENCE_API_KEY`,
 * so the proxy's usage records tell it apart from agent runs.
 */
export function resolveHttpInferenceRoute(provider: HttpInferenceProvider, source: EnvSource): ProxyRoute | undefined {
  const route = resolveProxyRoute(source);
  if (!route) return undefined;
  const explicit = perProviderPreference(provider, source);
  let useProxy: boolean;
  if (explicit) {
    useProxy = explicit === "proxy";
  } else if (HTTP_PROXY_BY_DEFAULT.has(provider)) {
    const global = parseAuthPreference(source.BOB_PROVIDER_AUTH_MODE);
    useProxy = global === undefined || global === "proxy";
  } else {
    useProxy = false;
  }
  if (!useProxy) return undefined;
  return { baseUrl: route.baseUrl, apiKey: trimmed(source.CLIPROXY_INFERENCE_API_KEY) ?? route.apiKey };
}

/** The proxy's OpenAI-shaped base (`…/v1`), for chat completions and responses. */
export function proxyOpenAiBase(route: ProxyRoute): string {
  return `${route.baseUrl}/v1`;
}

/** The proxy's Anthropic messages endpoint. */
export function proxyAnthropicMessagesUrl(route: ProxyRoute): string {
  return `${route.baseUrl}/v1/messages`;
}
