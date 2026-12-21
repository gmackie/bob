import { describe, expect, it } from "vitest";

import { bobClientKeysFromEnv, callerFingerprints, clientFingerprint } from "./budget/client-keys";
import { collectProxySnapshot } from "./proxy-monitor";

// The snapshot names Bob's callers by key fingerprint so pools can be built in
// Bob; the keys themselves never reach the wire.

describe("collectProxySnapshot callers", () => {
  it("reports caller fingerprints by caller and never a key", async () => {
    const env = { CLIPROXY_API_KEY: "sk-runner-key", CLIPROXY_INFERENCE_API_KEY: "sk-inference-key" };
    const snapshot = await collectProxySnapshot(
      {
        route: { baseUrl: "http://proxy.internal:8317", apiKey: "sk-runner-key" },
        callers: callerFingerprints(bobClientKeysFromEnv(env)),
        fetch: async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
      },
      new Date("2026-12-20T12:00:00Z"),
    );
    expect(snapshot.callers).toEqual({ bob: [clientFingerprint("sk-runner-key")], server: [clientFingerprint("sk-inference-key")] });
    expect(JSON.stringify(snapshot)).not.toContain("sk-");
  });

  it("leaves callers out when the host knows none", async () => {
    const snapshot = await collectProxySnapshot({
      route: { baseUrl: "http://proxy.internal:8317", apiKey: "k" },
      callers: { bob: [], server: [] },
      fetch: async () => new Response("{}", { status: 200 }),
    });
    expect(snapshot.callers).toBeUndefined();
  });
});
