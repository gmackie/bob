import { describe, expect, it } from "vitest";

import { ProxyControl } from "./proxy-control";

// Account repair and sign-in from Bob. Shapes follow CLIProxyAPI's v8
// management handlers (auth_files_v8.go, auth_files_provider_oauth.go,
// oauth_siwc.go, quota.go).

const route = { baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" };

type Call = { method: string; url: string; auth: string | null; body: unknown };
type Reply = { status?: number; body?: unknown; text?: string };

function harness(input: {
  managementKey?: string;
  accounts?: Array<{ id: string; provider?: string; status?: "ready" | "cooldown" | "disabled" | "error"; ref?: { name?: string; authIndex?: string } }>;
  reply?: (call: Call) => Reply;
  now?: () => number;
}) {
  const calls: Call[] = [];
  const sent: Record<string, unknown>[] = [];
  let refreshed = 0;
  const control = new ProxyControl({
    route,
    managementKey: "managementKey" in input ? input.managementKey : "mgmt",
    send: (msg) => sent.push(msg),
    accounts: () =>
      (input.accounts ?? []).map((a) => ({
        id: a.id,
        provider: a.provider ?? "claude",
        label: "g…@x",
        status: a.status ?? "ready",
        requests24h: { success: 0, failed: 0 },
        ...(a.ref ? { ref: a.ref } : {}),
      })),
    refreshSnapshot: async () => {
      refreshed += 1;
    },
    now: input.now,
    fetch: async (target, init) => {
      const request = new Request(target, init);
      let body: unknown = null;
      try {
        body = init?.body ? JSON.parse(String(init.body)) : null;
      } catch {
        body = String(init?.body);
      }
      const call = { method: request.method, url: request.url, auth: request.headers.get("authorization"), body };
      calls.push(call);
      const reply = input.reply?.(call) ?? { body: { status: "ok" } };
      if (reply.text !== undefined) return new Response(reply.text, { status: reply.status ?? 200 });
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { control, calls, sent, refreshed: () => refreshed };
}

const BASE = "http://proxy.internal:8317/v8/management";

describe("ProxyControl account repair", () => {
  it("verifies an account by its most specific handle", async () => {
    const h = harness({ accounts: [{ id: "c", ref: { name: "c.json", authIndex: "idx-1" } }] });
    await h.control.apply("r1", "verify", "c");
    expect(h.calls[0]).toMatchObject({ method: "POST", url: `${BASE}/credentials/verify`, auth: "Bearer mgmt", body: { auth_index: "idx-1" } });
    expect(h.sent[0]).toMatchObject({ type: "proxy_control_result", ok: true });
  });

  it("says plainly when the proxy is too old to verify", async () => {
    const h = harness({
      accounts: [{ id: "c", ref: { name: "c.json" } }],
      reply: () => ({ status: 404, text: "404 page not found" }),
    });
    await h.control.apply("r2", "verify", "c");
    expect(h.sent[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/cannot verify accounts.*upgrade/) });
  });

  it("keeps the proxy's own 404 wording when it gives one", async () => {
    const h = harness({
      accounts: [{ id: "c", status: "cooldown", ref: { authIndex: "idx-9" } }],
      reply: () => ({ status: 404, body: { error: "auth not found" } }),
    });
    await h.control.apply("r3", "reset_cooldown", "c");
    expect(h.calls[0]).toMatchObject({ method: "POST", url: `${BASE}/routing/cooldown/reset`, body: { auth_index: "idx-9" } });
    expect(h.sent[0]).toMatchObject({ ok: false, detail: "proxy answered HTTP 404: auth not found" });
  });

  it("refuses a cooldown reset without an auth_index", async () => {
    const h = harness({ accounts: [{ id: "c", ref: { name: "c.json" } }] });
    await h.control.apply("r4", "reset_cooldown", "c");
    expect(h.calls).toEqual([]);
    expect(h.sent[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/auth_index/) });
  });

  it("removes an account by credential file name", async () => {
    const h = harness({ accounts: [{ id: "c", ref: { name: "claude a.json", authIndex: "idx-1" } }] });
    await h.control.apply("r5", "remove", "c");
    expect(h.calls[0]).toMatchObject({ method: "DELETE", url: `${BASE}/credentials?name=claude+a.json`, auth: "Bearer mgmt", body: null });
    expect(h.refreshed()).toBe(1);
  });
});

describe("ProxyControl sign-in", () => {
  const started = (body: Record<string, unknown> = {}) => ({
    body: { status: "ok", url: "https://claude.ai/oauth/authorize?x=1", state: "st-1", ...body },
  });

  it("starts a sign-in for a new account and returns the URL to the requester only", async () => {
    const h = harness({ reply: () => started() });
    await h.control.signIn("s1", { step: "start", provider: "claude" });
    expect(h.calls[0]).toMatchObject({ method: "POST", url: `${BASE}/oauth/auth-url`, auth: "Bearer mgmt", body: { provider: "claude" } });
    expect(h.sent).toEqual([
      {
        type: "proxy_sign_in_result",
        requestId: "s1",
        ok: true,
        signIn: { step: "start", status: "pending", provider: "claude", state: "st-1", url: "https://claude.ai/oauth/authorize?x=1", flow: "redirect" },
      },
    ]);
  });

  it("maps Grok to the proxy's xai provider and reports device flows", async () => {
    const h = harness({ reply: () => started({ flow: "device", url: "https://accounts.x.ai/device" }) });
    await h.control.signIn("s2", { step: "start", provider: "grok" });
    expect(h.calls[0]!.body).toEqual({ provider: "xai" });
    expect(h.sent[0]).toMatchObject({ signIn: { flow: "device", provider: "grok" } });
  });

  it("signs an existing account in again in place, so the proxy can refuse a different account", async () => {
    const h = harness({ accounts: [{ id: "c", provider: "codex", status: "error", ref: { authIndex: "idx-4" } }], reply: () => started() });
    await h.control.signIn("s3", { step: "start", accountId: "c" });
    expect(h.calls[0]!.body).toEqual({ provider: "codex", auth_index: "idx-4" });
  });

  it("refuses providers Bob cannot sign in, and accounts it never reported", async () => {
    const h = harness({ accounts: [] });
    await h.control.signIn("s4", { step: "start", provider: "cursor-agent" });
    await h.control.signIn("s5", { step: "start", accountId: "ghost" });
    expect(h.calls).toEqual([]);
    expect(h.sent.map((m) => m.ok)).toEqual([false, false]);
  });

  it("refuses everything without a management key", async () => {
    const h = harness({ managementKey: undefined });
    await h.control.signIn("s6", { step: "start", provider: "claude" });
    expect(h.calls).toEqual([]);
    expect(h.sent[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/CLIPROXY_MANAGEMENT_KEY/) });
  });

  it("only polls, completes or cancels sign-ins it started", async () => {
    const h = harness({});
    await h.control.signIn("s7", { step: "status", state: "someone-elses" });
    expect(h.calls).toEqual([]);
    expect(h.sent[0]).toMatchObject({ ok: false, detail: expect.stringMatching(/unknown or expired/) });
  });

  it("polls status until the proxy saves the account, then refreshes the snapshot", async () => {
    let status = "wait";
    const h = harness({
      reply: (call) => (call.url.includes("/oauth/auth-url") ? started() : { body: { status } }),
    });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    await h.control.signIn("b", { step: "status", state: "st-1" });
    status = "ok";
    await h.control.signIn("c", { step: "status", state: "st-1" });
    expect(h.calls[1]).toMatchObject({ method: "GET", url: `${BASE}/oauth/status?state=st-1` });
    expect(h.sent.map((m) => (m.signIn as { status: string }).status)).toEqual(["pending", "pending", "ok"]);
    expect(h.refreshed()).toBe(1);
    // Finished sessions are forgotten.
    await h.control.signIn("d", { step: "status", state: "st-1" });
    expect(h.sent[3]).toMatchObject({ ok: false });
  });

  it("reports a failed sign-in with the proxy's redacted reason", async () => {
    const h = harness({
      reply: (call) =>
        call.url.includes("/oauth/auth-url")
          ? started()
          : { body: { status: "error", error: "Authenticated account does not match target credential" } },
    });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    await h.control.signIn("b", { step: "status", state: "st-1" });
    expect(h.sent[1]).toMatchObject({
      ok: true,
      signIn: { status: "error", detail: "Authenticated account does not match target credential" },
    });
  });

  it("hands a pasted redirect to the proxy's callback", async () => {
    const h = harness({ reply: (call) => (call.url.includes("/oauth/auth-url") ? started() : { body: { status: "ok" } }) });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    await h.control.signIn("b", { step: "complete", state: "st-1", redirectUrl: "http://localhost:54545/callback?code=abc&state=st-1" });
    expect(h.calls[1]).toMatchObject({
      method: "POST",
      url: `${BASE}/oauth/callback`,
      body: { provider: "claude", state: "st-1", redirect_url: "http://localhost:54545/callback?code=abc&state=st-1" },
    });
    expect(h.sent[1]).toMatchObject({ ok: true, signIn: { step: "complete", status: "pending" } });
  });

  it("refuses a paste that is not an address", async () => {
    const h = harness({ reply: () => started() });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    await h.control.signIn("b", { step: "complete", state: "st-1", redirectUrl: "code=abc" });
    expect(h.calls).toHaveLength(1);
    expect(h.sent[1]).toMatchObject({ ok: false });
  });

  it("cancels a sign-in on the proxy and forgets it", async () => {
    const h = harness({ reply: (call) => (call.url.includes("/oauth/auth-url") ? started() : { body: { status: "ok", cancelled: true } }) });
    await h.control.signIn("a", { step: "start", provider: "kimi" });
    await h.control.signIn("b", { step: "cancel", state: "st-1" });
    expect(h.calls[1]).toMatchObject({ method: "DELETE", url: `${BASE}/oauth/session?state=st-1` });
    expect(h.sent[1]).toMatchObject({ ok: true, signIn: { status: "cancelled" } });
    await h.control.signIn("c", { step: "status", state: "st-1" });
    expect(h.sent[2]).toMatchObject({ ok: false });
  });

  it("forgets sign-ins after half an hour", async () => {
    let now = 1_000_000;
    const h = harness({ reply: () => started(), now: () => now });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    now += 31 * 60_000;
    await h.control.signIn("b", { step: "status", state: "st-1" });
    expect(h.sent[1]).toMatchObject({ ok: false, detail: expect.stringMatching(/expired/) });
  });

  it("rejects a start answer without a usable URL", async () => {
    const h = harness({ reply: () => ({ body: { status: "ok", state: "st-1", url: "javascript:alert(1)" } }) });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    expect(h.sent[0]).toMatchObject({ ok: false });
  });

  it("never echoes a key in a sign-in result", async () => {
    const h = harness({ managementKey: "super-secret-mgmt", reply: () => ({ status: 500, body: { error: "boom" } }) });
    await h.control.signIn("a", { step: "start", provider: "claude" });
    expect(JSON.stringify(h.sent)).not.toContain("super-secret");
    expect(JSON.stringify(h.sent)).not.toContain("proxy-key");
  });
});
