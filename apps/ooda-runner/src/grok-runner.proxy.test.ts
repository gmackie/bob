import { describe, expect, it } from "vitest";

import { completeGrok, grokEndpoint } from "./grok-runner";

const ROUTED = { CLIPROXY_BASE_URL: "http://proxy.internal:8317", CLIPROXY_API_KEY: "proxy-key" };

describe("grok over HTTP", () => {
  it("goes through the proxy's xAI subscription when the host is routed, without an xAI key", () => {
    expect(grokEndpoint(ROUTED)).toEqual({ url: "http://proxy.internal:8317/v1/chat/completions", key: "proxy-key", via: "proxy" });
  });

  it("falls back to the xAI API only when not routed, and is unavailable with neither", () => {
    expect(grokEndpoint({ XAI_API_KEY: "xai-key" })).toEqual({ url: "https://api.x.ai/v1/chat/completions", key: "xai-key", via: "xai" });
    expect(grokEndpoint({ ...ROUTED, XAI_API_KEY: "xai-key", BOB_PROVIDER_AUTH_MODE_GROK: "api_key" })?.via).toBe("xai");
    expect(grokEndpoint({})).toBeUndefined();
  });

  it("sends the request where the endpoint says, with its key", async () => {
    const seen: Request[] = [];
    const result = await completeGrok("grok-4.7", [{ role: "user", content: "hi" }], {
      env: ROUTED,
      json: true,
      fetch: async (target, init) => {
        seen.push(new Request(target, init));
        return new Response(JSON.stringify({ choices: [{ message: { content: "hello" } }] }), { status: 200 });
      },
    });
    expect(result.text).toBe("hello");
    expect(seen[0]?.url).toBe("http://proxy.internal:8317/v1/chat/completions");
    expect(seen[0]?.headers.get("authorization")).toBe("Bearer proxy-key");
    expect(await seen[0]?.json()).toMatchObject({ model: "grok-4.7", response_format: { type: "json_object" } });
  });

  it("names the proxy in a failure so the operator looks in the right place", async () => {
    await expect(
      completeGrok("grok-4.7", [], { env: ROUTED, fetch: async () => new Response("no ready account", { status: 503 }) }),
    ).rejects.toThrow(/grok 503 \(via proxy\)/);
  });
});
