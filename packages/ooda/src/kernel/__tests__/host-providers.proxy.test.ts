import { describe, expect, it, vi } from "vitest";

import { createHostProviderClients, hostProviderConfigFromEnv } from "../host-providers";

// The conversational host goes through the inference proxy's subscriptions
// when the host is routed, instead of metered vendor keys.

const ROUTED = { CLIPROXY_BASE_URL: "http://proxy.internal:8317", CLIPROXY_API_KEY: "proxy-key" };

function fetchReturning(body: unknown) {
  return vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(Response.json(body)));
}

describe("host providers through the inference proxy", () => {
  it("routes Grok and Claude by default and leaves OpenAI on its vendor key", () => {
    const config = hostProviderConfigFromEnv({ ...ROUTED, OPENAI_API_KEY: "sk-openai" });
    expect(config.proxy).toEqual({
      grok: { baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" },
      claude: { baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" },
    });
    expect(config.openaiApiKey).toBe("sk-openai");
  });

  it("builds a Grok host on the proxy's Responses endpoint without an xAI key", async () => {
    const fetchImpl = fetchReturning({ id: "r1", output_text: '{"display":"Hi","speakable":null}' });
    const clients = createHostProviderClients(hostProviderConfigFromEnv(ROUTED), fetchImpl);
    expect(clients.map((c) => c.id)).toEqual(["grok", "claude"]);
    await clients[0]?.complete({ system: "s", messages: [{ role: "user", content: "Hello" }] });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://proxy.internal:8317/v1/responses");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer proxy-key" });
  });

  it("sends Claude to the proxy's messages endpoint with the proxy key", async () => {
    const fetchImpl = fetchReturning({ id: "m1", content: [{ type: "text", text: '{"display":"Hi","speakable":null}' }] });
    const [, claude] = createHostProviderClients(hostProviderConfigFromEnv({ ...ROUTED, ANTHROPIC_API_KEY: "sk-ant" }), fetchImpl);
    await claude?.complete({ system: "s", messages: [{ role: "user", content: "Hello" }] });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://proxy.internal:8317/v1/messages");
    expect(init?.headers).toMatchObject({ "x-api-key": "proxy-key" });
  });

  it("uses the vendor API exactly as before when the host opts out", () => {
    const config = hostProviderConfigFromEnv({ ...ROUTED, BOB_PROVIDER_AUTH_MODE: "api_key", XAI_API_KEY: "xai-key" });
    expect(config.proxy).toEqual({});
    const clients = createHostProviderClients(config, fetchReturning({}));
    expect(clients.map((c) => c.id)).toEqual(["grok"]);
  });
});
