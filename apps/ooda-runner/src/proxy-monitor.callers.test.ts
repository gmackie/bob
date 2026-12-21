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

  it("summarises Bob's pools by caller, in Bob's provider names, with no fingerprint", async () => {
    const env = { CLIPROXY_API_KEY: "sk-runner-key", CLIPROXY_INFERENCE_API_KEY: "sk-inference-key" };
    const callers = callerFingerprints(bobClientKeysFromEnv(env));
    const bobFp = clientFingerprint("sk-runner-key");
    const otherFp = "f".repeat(64);
    const pools = {
      client_pools: [
        { name: "bob-runs", clients: [bobFp], fallback: "deny", providers: { claude: ["00aa11bb22cc33dd"], xai: ["1122334455667788"] } },
        { name: "ci", clients: [otherFp], fallback: "any", providers: { claude: ["99aa11bb22cc33dd"] } },
        { name: "everyone", clients: ["*"], fallback: "any", providers: { claude: ["99aa11bb22cc33dd"] } },
      ],
      client_key_count: 3,
      known_fingerprints: [bobFp, otherFp],
      stats: {},
    };
    const snapshot = await collectProxySnapshot(
      {
        route: { baseUrl: "http://proxy.internal:8317", apiKey: "sk-runner-key" },
        managementKey: "mgmt-key",
        callers,
        fetch: async (target) => {
          const url = new Request(target).url;
          if (url.includes("/v8/management/credentials")) return new Response(JSON.stringify({ files: [] }), { status: 200 });
          if (url.includes("/v8/management/routing/client-pools")) return new Response(JSON.stringify(pools), { status: 200 });
          if (url.endsWith("/v1/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
          return new Response("not found", { status: 404 });
        },
      },
      new Date("2026-12-20T12:00:00Z"),
    );
    expect(snapshot.pools).toEqual([
      { caller: "bob", fallback: "deny", providers: { claude: ["00aa11bb22cc33dd"], grok: ["1122334455667788"] } },
      { caller: "everyone", fallback: "any", providers: { claude: ["99aa11bb22cc33dd"] } },
    ]);
    expect(JSON.stringify(snapshot.pools)).not.toContain(bobFp);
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
