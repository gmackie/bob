/**
 * Inference-proxy routing, shared by everything that probes or runs a provider
 * CLI: the runner's credential surface, the execution daemon, the agent-health
 * CLI, and the runner's job broker. One resolver so they cannot disagree about
 * whether a host is on the proxy.
 *
 * The resolver itself lives in @gmacko/core/inference-proxy, so HTTP callers
 * (including OODA's, which may not import Bob) use the same rules. This module
 * re-exports it for existing callers and adds the CLI probe options.
 *
 * The proxy is a transport of the subscription auth mode, not a third mode:
 * the accounts behind it are subscriptions and the billing policy is unchanged.
 */

import {
  resolveProviderAuthPreference,
  resolveProxyRoute,
  type EnvSource,
} from "@gmacko/core/inference-proxy";

import type { ProbeOptions } from "./cli-provider.js";

export {
  proxySupportsProvider,
  resolveHttpInferenceRoute,
  resolveProviderAuthPreference,
  resolveProxyRoute,
  type HttpInferenceProvider,
  type ProviderAuthPreference,
  type ProxyRoute,
} from "@gmacko/core/inference-proxy";

/**
 * Probe options for a provider on this host: the proxy route when the provider
 * is routed through it, nothing otherwise (host-local probe). `fetch` is
 * injectable so the callers' tests stay deterministic.
 */
export function probeOptionsFor(
  provider: string,
  source: EnvSource,
  fetchImpl?: typeof fetch,
): ProbeOptions {
  const route = resolveProxyRoute(source);
  if (!route || resolveProviderAuthPreference(provider, source) !== "proxy") return {};
  return { proxy: { ...route, ...(fetchImpl ? { fetch: fetchImpl } : {}) } };
}
