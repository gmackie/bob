import { afterEach, describe, expect, it, vi } from "vitest";

import { proxySignIn } from "./proxyControl";

// Sign-in waits for the daemon's answer and returns it to this caller only:
// `start` carries the provider's sign-in URL.

const owner = { id: "ws-1", ownerUserId: "user-owner" };

function ctx(user: string) {
  return {
    db: { query: { workspaces: { findFirst: () => Promise.resolve(owner) } } },
    userId: user,
  } as unknown as Parameters<typeof proxySignIn>[0];
}

const start = { workspaceId: "ws-1", requestId: "req-12345678", step: "start" as const, provider: "claude" };

describe("proxySignIn", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.GATEWAY_URL;
    delete process.env.NUDGE_SHARED_SECRET;
  });

  function gateway(status: number, body: unknown) {
    process.env.GATEWAY_URL = "http://gateway.internal";
    process.env.NUDGE_SHARED_SECRET = "shared";
    const calls: { url: string; body: unknown; authorization: string | null }[] = [];
    globalThis.fetch = async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      calls.push({ url: request.url, body: JSON.parse(await request.text()), authorization: request.headers.get("authorization") });
      return new Response(JSON.stringify(body), { status });
    };
    return calls;
  }

  it("relays an owner's step and returns the daemon's answer", async () => {
    const calls = gateway(200, {
      ok: true,
      signIn: { step: "start", status: "pending", provider: "claude", state: "st-1", url: "https://claude.ai/x", flow: "redirect" },
    });
    const result = await proxySignIn(ctx("user-owner"), start);
    expect(calls[0]).toEqual({
      url: "http://gateway.internal/internal/proxy-sign-in",
      body: { workspaceId: "ws-1", requestId: "req-12345678", step: "start", provider: "claude" },
      authorization: "Bearer shared",
    });
    expect(result).toEqual({
      ok: true,
      requestId: "req-12345678",
      signIn: { step: "start", status: "pending", provider: "claude", state: "st-1", url: "https://claude.ai/x", flow: "redirect" },
    });
  });

  it("passes through a refusal with its reason", async () => {
    gateway(200, { ok: false, detail: "unknown or expired sign-in; start it again" });
    await expect(
      proxySignIn(ctx("user-owner"), { workspaceId: "ws-1", requestId: "req-12345678", step: "status", state: "st-1" }),
    ).resolves.toEqual({ ok: false, requestId: "req-12345678", detail: "unknown or expired sign-in; start it again" });
  });

  it("drops a malformed sign-in shape instead of passing it on", async () => {
    gateway(200, { ok: true, signIn: { step: "start", status: "owned" } });
    const result = await proxySignIn(ctx("user-owner"), start);
    expect(result).toEqual({ ok: true, requestId: "req-12345678" });
  });

  it("refuses a non-owner before reaching the gateway", async () => {
    process.env.GATEWAY_URL = "http://gateway.internal";
    process.env.NUDGE_SHARED_SECRET = "shared";
    const spy = vi.fn<typeof fetch>();
    globalThis.fetch = spy;
    await expect(proxySignIn(ctx("user-other"), start)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("names an offline daemon and a slow one differently", async () => {
    gateway(503, { error: "Host daemon is not connected" });
    await expect(proxySignIn(ctx("user-owner"), start)).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    gateway(504, { error: "slow" });
    await expect(proxySignIn(ctx("user-owner"), start)).rejects.toMatchObject({ code: "TIMEOUT" });
  });
});
