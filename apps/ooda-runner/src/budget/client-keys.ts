/**
 * Bob's own proxy client keys, by caller, and their fingerprints.
 *
 * The proxy's usage records name the client key each request presented. Bob
 * knows which of those keys are its own:
 *
 * - `bob` (agent runs): the runners' `CLIPROXY_API_KEY`, plus any extra runner
 *   keys listed in `BOB_BUDGET_BOB_API_KEYS`.
 * - `server` (server-side inference): `CLIPROXY_INFERENCE_API_KEY` where a host
 *   sets one, plus `BOB_BUDGET_SERVER_API_KEYS` on the budget collector, which
 *   lists the server-side keys of every host.
 *
 * A key listed for both counts as `server`. Every other key is interactive.
 * The keys stay in memory; only their SHA-256 fingerprints (lowercase hex, the
 * same value the proxy's client pools use) ever leave the process.
 */

import { createHash } from "node:crypto";

export type BobCaller = "bob" | "server";

export interface BobClientKeys {
  bob: string[];
  server: string[];
}

const list = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);

/** Bob's proxy client keys from the environment, by caller. */
export function bobClientKeysFromEnv(env: Record<string, string | undefined>): BobClientKeys {
  const server = [...new Set([...list(env.CLIPROXY_INFERENCE_API_KEY), ...list(env.BOB_BUDGET_SERVER_API_KEYS)])];
  const serverSet = new Set(server);
  const bob = [...new Set([...list(env.CLIPROXY_API_KEY), ...list(env.BOB_BUDGET_BOB_API_KEYS)])].filter((key) => !serverSet.has(key));
  return { bob, server };
}

/** Lowercase hex SHA-256 of the exact key string, as the proxy's client pools name callers. */
export function clientFingerprint(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** Fingerprints only, sorted and de-duplicated; safe to put on the wire. */
export function callerFingerprints(keys: BobClientKeys): { bob: string[]; server: string[] } {
  const fingerprints = (values: string[]) => [...new Set(values.map(clientFingerprint))].sort();
  return { bob: fingerprints(keys.bob), server: fingerprints(keys.server) };
}
