import { afterEach, describe, expect, it, vi } from "vitest";

import { completeChat } from "../../inference/providers";
import { readInferenceKeys } from "../../inference/env";
import {
  proxySupportsProvider,
  resolveHttpInferenceRoute,
  resolveProviderAuthPreference,
  resolveProxyRoute,
} from "../index";

const ROUTED = { CLIPROXY_BASE_URL: "http://proxy.internal:8317/", CLIPROXY_API_KEY: "proxy-key" };

describe("resolveProxyRoute", () => {
  it("needs both halves and trims the trailing slash", () => {
    expect(resolveProxyRoute(ROUTED)).toEqual({ baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" });
    expect(resolveProxyRoute({ CLIPROXY_BASE_URL: "http://p" })).toBeUndefined();
    expect(resolveProxyRoute({ CLIPROXY_API_KEY: "k" })).toBeUndefined();
  });
});

describe("CLI routing (unchanged by the move to core)", () => {
  it("routes the CLIs that honour a base URL and never claims Grok's", () => {
    expect(resolveProviderAuthPreference("claude", ROUTED)).toBe("proxy");
    expect(resolveProviderAuthPreference("codex", ROUTED)).toBe("proxy");
    expect(resolveProviderAuthPreference("grok", ROUTED)).toBe("subscription");
    expect(proxySupportsProvider("grok")).toBe(false);
  });

  it("lets a per-provider override beat the host-wide one", () => {
    expect(resolveProviderAuthPreference("claude", { ...ROUTED, BOB_PROVIDER_AUTH_MODE: "api_key", BOB_PROVIDER_AUTH_MODE_CLAUDE: "proxy" })).toBe("proxy");
  });
});

describe("resolveHttpInferenceRoute", () => {
  it("routes Claude and Grok HTTP calls through the proxy by default", () => {
    expect(resolveHttpInferenceRoute("claude", ROUTED)).toEqual({ baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" });
    expect(resolveHttpInferenceRoute("grok", ROUTED)).toEqual({ baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" });
  });

  it("keeps OpenAI HTTP calls on the vendor API unless that provider opts in", () => {
    expect(resolveHttpInferenceRoute("openai", ROUTED)).toBeUndefined();
    // The host-wide switch does not turn on an opt-in provider…
    expect(resolveHttpInferenceRoute("openai", { ...ROUTED, BOB_PROVIDER_AUTH_MODE: "proxy" })).toBeUndefined();
    // …only its own override does.
    expect(resolveHttpInferenceRoute("openai", { ...ROUTED, BOB_PROVIDER_AUTH_MODE_OPENAI: "proxy" })).toBeDefined();
  });

  it("honours an opt-out, host-wide or per provider", () => {
    expect(resolveHttpInferenceRoute("claude", { ...ROUTED, BOB_PROVIDER_AUTH_MODE: "api_key" })).toBeUndefined();
    expect(resolveHttpInferenceRoute("grok", { ...ROUTED, BOB_PROVIDER_AUTH_MODE_GROK: "api_key" })).toBeUndefined();
    expect(resolveHttpInferenceRoute("claude", { ...ROUTED, BOB_PROVIDER_AUTH_MODE: "api_key", BOB_PROVIDER_AUTH_MODE_CLAUDE: "proxy" })).toBeDefined();
  });

  it("prefers the server-side inference key so the proxy can tell it from agent runs", () => {
    expect(resolveHttpInferenceRoute("claude", { ...ROUTED, CLIPROXY_INFERENCE_API_KEY: " inference-key " })?.apiKey).toBe("inference-key");
  });

  it("is undefined without a route", () => {
    expect(resolveHttpInferenceRoute("claude", {})).toBeUndefined();
  });
});

describe("core inference through the proxy", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function capture(reply: unknown) {
    const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
    globalThis.fetch = vi.fn(async (target: string | URL | Request, init?: RequestInit) => {
      const request = new Request(target, init);
      calls.push({ url: request.url, headers: request.headers, body: JSON.parse(await request.text()) });
      return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return calls;
  }

  it("sends Anthropic calls to the proxy's messages endpoint with the proxy key and no vendor key", async () => {
    const calls = capture({ content: [{ type: "text", text: "hi" }], usage: { input_tokens: 3, output_tokens: 1 } });
    const keys = readInferenceKeys(ROUTED);
    const result = await completeChat(keys, { api: "anthropic", model: "claude-sonnet-5-5" }, { model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "hello" }] });
    expect(result.text).toBe("hi");
    expect(calls[0]?.url).toBe("http://proxy.internal:8317/v1/messages");
    expect(calls[0]?.headers.get("x-api-key")).toBe("proxy-key");
    expect(calls[0]?.body.model).toBe("claude-sonnet-5-5");
  });

  it("sends xAI calls to the proxy's chat completions", async () => {
    const calls = capture({ choices: [{ message: { content: "ok" } }] });
    await completeChat(readInferenceKeys(ROUTED), { api: "xai", model: "grok-4.7" }, { model: "xai/grok-4.7", messages: [{ role: "user", content: "hello" }] });
    expect(calls[0]?.url).toBe("http://proxy.internal:8317/v1/chat/completions");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer proxy-key");
  });

  it("keeps OpenAI calls on the vendor API by default", async () => {
    const calls = capture({ choices: [{ message: { content: "ok" } }] });
    await completeChat(readInferenceKeys({ ...ROUTED, OPENAI_API_KEY: "sk-openai" }), { api: "openai", model: "gpt-4o-mini" }, { model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "hello" }] });
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("calls the vendor as before when the host is not on the proxy", async () => {
    const calls = capture({ content: [{ type: "text", text: "hi" }] });
    await completeChat(readInferenceKeys({ ANTHROPIC_API_KEY: "sk-ant" }), { api: "anthropic", model: "claude-sonnet-5-5" }, { model: "anthropic/claude-sonnet-5-5", messages: [{ role: "user", content: "hello" }] });
    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]?.headers.get("x-api-key")).toBe("sk-ant");
  });
});
