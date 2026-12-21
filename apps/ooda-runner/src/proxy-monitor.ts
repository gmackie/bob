/**
 * Inference-proxy monitor: one poll of CLIProxyAPI, folded into the redacted
 * `ProxySnapshotWire` that rides inside the host snapshot heartbeat.
 *
 * Two keys, deliberately kept apart:
 *
 * - `GET /v1/models` with the proxy API key — the same call the probe makes —
 *   answers "is the proxy up and does it accept this host's key", and lists
 *   the models it serves per provider. This is all a host can know without
 *   management access, and it is enough for the agent lights.
 * - The management key reads `GET /v8/management/credentials` ("which
 *   accounts, in what state", plus the proxy's version in its response
 *   headers), `GET /v8/management/observability/requests/in-flight` (counts
 *   only), `GET /v8/management/routing/client-pools` (summarised to Bob's own
 *   pools, without fingerprints) and, at most every few hours,
 *   `GET /v8/management/server/latest-version`.
 *   Optional: a host without the management key still reports reachability and
 *   says why accounts are absent.
 *
 * Neither key is ever written into the snapshot. `origin` is scheme+host+port
 * only, so a proxy mounted under a path cannot leak that path either.
 */

import { redactDetail, type ProxyRoute } from "@bob/execution/providers";
import {
  foldProxyAccounts,
  normalizeProxyProvider,
  parseClientPoolsDocument,
  summarizeClientPools,
  summarizeProxyUsage,
  type ManagementAuthFile,
  type ProxyPoolSummaryWire,
  type ProxySnapshotWire,
} from "@bob/ws";

import { describeManagementStatus, managementFetch, MANAGEMENT_PATHS } from "./proxy-management";

export interface ProxyMonitorOptions {
  route: ProxyRoute;
  /** `CLIPROXY_MANAGEMENT_KEY`; when absent, accounts are not fetched. */
  managementKey?: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Fingerprints of Bob's own client keys by caller (see budget/client-keys.ts); never the keys. */
  callers?: { bob: string[]; server: string[] };
}

const DEFAULT_TIMEOUT_MS = 8_000;
/** The proxy asks GitHub for its latest release; nobody needs that more often. */
const LATEST_VERSION_TTL_MS = 6 * 60 * 60_000;
const MAX_MODELS_PER_PROVIDER = 50;

const latestVersionCache = new Map<string, { value?: string; at: number }>();

/** Tests only. */
export function resetLatestVersionCache(): void {
  latestVersionCache.clear();
}

function originOf(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return url.origin;
  } catch {
    return baseUrl.replace(/\/+$/, "");
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "request failed";
}

/** Model ids per Bob provider, from an OpenAI-shaped `/v1/models` body. */
export function modelsByProvider(body: unknown): Record<string, string[]> | undefined {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return undefined;
  const byProvider: Record<string, string[]> = {};
  for (const entry of data) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    const owner = typeof entry?.owned_by === "string" ? entry.owned_by.trim() : "";
    if (!id || !owner) continue;
    const provider = normalizeProxyProvider(owner);
    const list = (byProvider[provider] ??= []);
    if (list.length < MAX_MODELS_PER_PROVIDER && !list.includes(id)) list.push(id);
  }
  for (const list of Object.values(byProvider)) list.sort();
  return byProvider;
}

async function readLatestVersion(
  base: string,
  managementKey: string,
  doFetch: typeof fetch,
  timeoutMs: number,
  now: Date,
): Promise<string | undefined> {
  const cached = latestVersionCache.get(base);
  if (cached && now.getTime() - cached.at < LATEST_VERSION_TTL_MS) return cached.value;
  let value: string | undefined;
  try {
    const response = await managementFetch({
      baseUrl: base,
      managementKey,
      path: MANAGEMENT_PATHS.latestVersion,
      fetch: doFetch,
      timeoutMs,
    });
    if (response.ok) {
      const body = (await response.json()) as { "latest-version"?: unknown };
      const text = typeof body["latest-version"] === "string" ? body["latest-version"].trim() : "";
      value = text && text.length <= 64 ? text : undefined;
    }
  } catch {
    value = undefined;
  }
  // Remember failures too: a proxy that cannot reach GitHub must not be asked every heartbeat.
  latestVersionCache.set(base, { value, at: now.getTime() });
  return value;
}

async function readInFlight(
  base: string,
  managementKey: string,
  doFetch: typeof fetch,
  timeoutMs: number,
): Promise<ProxySnapshotWire["inFlight"]> {
  try {
    const response = await managementFetch({
      baseUrl: base,
      managementKey,
      path: MANAGEMENT_PATHS.inFlight,
      fetch: doFetch,
      timeoutMs,
    });
    // Older proxies have no such route; that is not worth a warning.
    if (!response.ok) return undefined;
    const body = (await response.json()) as { in_flight?: unknown; by_provider?: unknown; oldest_started_at?: unknown };
    const total = Number(body.in_flight);
    if (!Number.isFinite(total) || total < 0) return undefined;
    const byProvider: Record<string, number> = {};
    if (body.by_provider && typeof body.by_provider === "object") {
      for (const [name, count] of Object.entries(body.by_provider as Record<string, unknown>)) {
        const n = Number(count);
        if (!Number.isFinite(n) || n <= 0) continue;
        const provider = normalizeProxyProvider(name);
        byProvider[provider] = (byProvider[provider] ?? 0) + n;
      }
    }
    const oldest = typeof body.oldest_started_at === "string" ? Date.parse(body.oldest_started_at) : Number.NaN;
    return {
      total,
      byProvider,
      ...(Number.isFinite(oldest) ? { oldestStartedAt: new Date(oldest).toISOString() } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Bob's pools for the pool alerts; undefined when the proxy has no such route or the read fails. */
async function readClientPools(
  base: string,
  managementKey: string,
  doFetch: typeof fetch,
  timeoutMs: number,
  callers: ProxyMonitorOptions["callers"],
): Promise<ProxyPoolSummaryWire[] | undefined> {
  try {
    const response = await managementFetch({ baseUrl: base, managementKey, path: MANAGEMENT_PATHS.clientPools, fetch: doFetch, timeoutMs });
    if (!response.ok) return undefined;
    const doc = parseClientPoolsDocument(await response.json());
    return doc ? summarizeClientPools(doc.pools, callers) : undefined;
  } catch {
    return undefined;
  }
}

export async function collectProxySnapshot(
  options: ProxyMonitorOptions,
  now = new Date(),
): Promise<ProxySnapshotWire> {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = options.route.baseUrl.replace(/\/+$/, "");
  const snapshot: ProxySnapshotWire = {
    origin: originOf(options.route.baseUrl),
    reachable: false,
    checkedAt: now.toISOString(),
    ...(options.callers && (options.callers.bob.length || options.callers.server.length) ? { callers: options.callers } : {}),
  };

  // Reachability and served models, with the inference key.
  const started = Date.now();
  try {
    const response = await doFetch(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${options.route.apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    snapshot.latencyMs = Date.now() - started;
    // A 401 here means the *inference* key is wrong; the probe reports that
    // per provider. The proxy itself is up, which is what this field means.
    snapshot.reachable = response.status < 500;
    if (response.ok) {
      try {
        const models = modelsByProvider(await response.json());
        if (models && Object.keys(models).length > 0) snapshot.models = models;
      } catch {
        // Reachable is what matters; an unreadable list is just absent.
      }
    }
  } catch {
    snapshot.reachable = false;
    return snapshot;
  }

  // Accounts, with the management key.
  if (!options.managementKey) {
    snapshot.managementError = "management key not configured";
    return snapshot;
  }
  try {
    const response = await managementFetch({
      baseUrl: base,
      managementKey: options.managementKey,
      path: MANAGEMENT_PATHS.credentials,
      fetch: doFetch,
      timeoutMs,
    });
    const version = response.headers.get("x-cpa-version")?.trim();
    if (version && version.length <= 64) snapshot.version = version;
    if (!response.ok) {
      snapshot.managementError = describeManagementStatus(response.status);
      return snapshot;
    }
    const body = (await response.json()) as { files?: ManagementAuthFile[] } | ManagementAuthFile[];
    const files = Array.isArray(body) ? body : (body.files ?? []);
    const accounts = foldProxyAccounts(files, now, { redact: redactDetail });
    snapshot.accounts = accounts;
    snapshot.usage = summarizeProxyUsage(accounts);
  } catch (error) {
    snapshot.managementError = `management API failed: ${describe(error)}`;
    return snapshot;
  }

  const [inFlight, latestVersion, pools] = await Promise.all([
    readInFlight(base, options.managementKey, doFetch, timeoutMs),
    readLatestVersion(base, options.managementKey, doFetch, timeoutMs, now),
    readClientPools(base, options.managementKey, doFetch, timeoutMs, options.callers),
  ]);
  if (inFlight) snapshot.inFlight = inFlight;
  if (latestVersion) snapshot.latestVersion = latestVersion;
  if (pools) snapshot.pools = pools;
  return snapshot;
}
