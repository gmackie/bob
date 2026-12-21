import { describe, expect, it } from "vitest";

import { ProxyControl } from "./proxy-control";
import { CODEX_RESET_CREDIT_ENDPOINTS, codexResetCreditCall, routingConfigPath } from "./proxy-management";

// proxy_manage: an action name and checked parameters in, one fixed
// management call out, answered privately. Responses below are recorded
// shapes from the fork (contract §2-§5), with fake values.

const route = { baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" };
const FP = "a".repeat(64);
const ETAG = '"3f2a9c"';

type Call = { method: string; url: string; auth: string | null; ifMatch: string | null; body: unknown };
type Reply = { status?: number; body?: unknown; etag?: string };

function harness(replies: Record<string, Reply | ((call: Call) => Reply)> = {}, opts: { managementKey?: string } = {}) {
  const calls: Call[] = [];
  const sent: Record<string, unknown>[] = [];
  let refreshed = 0;
  const control = new ProxyControl({
    route,
    managementKey: "managementKey" in opts ? opts.managementKey : "mgmt",
    send: (msg) => sent.push(msg),
    accounts: () => [
      { id: "claude-a", provider: "claude", label: "a…@x", status: "ready", requests24h: { success: 0, failed: 0 }, ref: { name: "claude-a.json", authIndex: "0123456789abcdef" } },
      { id: "codex-a", provider: "codex", label: "c…@x", status: "ready", requests24h: { success: 0, failed: 0 }, ref: { name: "codex-a.json", authIndex: "fedcba9876543210" } },
    ],
    refreshSnapshot: async () => {
      refreshed += 1;
    },
    fetch: async (target, init) => {
      const request = new Request(target, init);
      let body: unknown = null;
      try {
        body = init?.body ? JSON.parse(String(init.body)) : null;
      } catch {
        body = String(init?.body);
      }
      const call = { method: request.method, url: request.url, auth: request.headers.get("authorization"), ifMatch: request.headers.get("if-match"), body };
      calls.push(call);
      const path = new URL(request.url).pathname;
      const key = `${request.method} ${path}`;
      const found = replies[key];
      const reply = typeof found === "function" ? found(call) : (found ?? { status: 200, body: {} });
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json", ...(reply.etag ? { etag: reply.etag } : {}) },
      });
    },
  });
  const answer = () => sent.at(-1) as Record<string, unknown>;
  return { control, calls, sent, answer, refreshed: () => refreshed };
}

describe("proxy_manage", () => {
  it("refuses unknown actions before any call reaches the proxy", async () => {
    const h = harness();
    await h.control.manage("r1", { action: "credentials_download" });
    await h.control.manage("r2", { action: "api_call", params: { url: "https://evil.example" } });
    expect(h.calls).toEqual([]);
    expect(h.sent).toEqual([
      { type: "proxy_manage_result", requestId: "r1", ok: false, detail: "unknown proxy action credentials_download" },
      { type: "proxy_manage_result", requestId: "r2", ok: false, detail: "unknown proxy action api_call" },
    ]);
  });

  it("refuses without the management key and for an account the runner did not report", async () => {
    const noKey = harness({}, { managementKey: undefined });
    await noKey.control.manage("r", { action: "client_pools_get" });
    expect(noKey.answer()).toMatchObject({ ok: false, detail: expect.stringContaining("CLIPROXY_MANAGEMENT_KEY") });
    const h = harness();
    await h.control.manage("r", { action: "credential_models", accountId: "forged" });
    expect(h.calls).toEqual([]);
    expect(h.answer()).toMatchObject({ ok: false, detail: "unknown account forged" });
  });

  it("patches only the five routing fields, by file name, and refreshes the snapshot", async () => {
    const h = harness({ "PATCH /v8/management/credentials/fields": { body: { status: "ok" } } });
    await h.control.manage("r", {
      action: "credential_fields_set",
      accountId: "claude-a",
      params: { fields: { priority: 5, weight: 2, note: "bob only", excludedModels: ["claude-haiku-4"], disableCooling: false, prefix: "bob", proxy_url: "socks5://x", headers: { x: "y" } } },
    });
    expect(h.calls).toEqual([
      {
        method: "PATCH",
        url: "http://proxy.internal:8317/v8/management/credentials/fields",
        auth: "Bearer mgmt",
        ifMatch: null,
        body: { name: "claude-a.json", priority: 5, weight: 2, note: "bob only", excluded_models: ["claude-haiku-4"], disable_cooling: false },
      },
    ]);
    expect(h.answer()).toEqual({ type: "proxy_manage_result", requestId: "r", ok: true });
    expect(h.refreshed()).toBe(1);
  });

  it("lists the models an account can serve", async () => {
    const h = harness({ "GET /v8/management/credentials/models": { body: { models: [{ id: "claude-opus-5-5", display_name: "Opus", owned_by: "anthropic" }, { bogus: 1 }] } } });
    await h.control.manage("r", { action: "credential_models", accountId: "claude-a" });
    expect(h.calls[0]!.url).toBe("http://proxy.internal:8317/v8/management/credentials/models?name=claude-a.json");
    expect(h.answer()).toMatchObject({ ok: true, data: { kind: "models", models: [{ id: "claude-opus-5-5", displayName: "Opus", ownedBy: "anthropic" }] } });
    expect(h.refreshed()).toBe(0);
  });

  it("reads pools with their ETag and writes them with If-Match", async () => {
    const doc = {
      client_pools: [{ name: "bob-runs", clients: [FP], fallback: "any", providers: { claude: ["0123456789abcdef"] } }],
      client_key_count: 6,
      known_fingerprints: [FP],
      stats: { "bob-runs": { claude: { restricted: 3, fallback: 1, denied: 0, last_fallback_at: "2026-12-20T10:00:00Z", last_denied_at: null } } },
    };
    const h = harness({
      "GET /v8/management/routing/client-pools": { body: doc, etag: ETAG },
      "PUT /v8/management/routing/client-pools": (call) => (call.ifMatch === ETAG ? { body: doc, etag: '"next"' } : { status: 412, body: doc, etag: ETAG }),
    });
    await h.control.manage("read", { action: "client_pools_get" });
    expect(h.answer()).toMatchObject({
      ok: true,
      etag: ETAG,
      data: { kind: "client_pools", clientKeyCount: 6, pools: doc.client_pools, stats: { "bob-runs": { claude: { restricted: 3, fallback: 1, lastFallbackAt: "2026-12-20T10:00:00.000Z", lastDeniedAt: null } } } },
    });

    await h.control.manage("write", { action: "client_pools_set", params: { pools: doc.client_pools, etag: ETAG } });
    expect(h.calls[1]).toMatchObject({ method: "PUT", ifMatch: ETAG, body: { client_pools: doc.client_pools } });
    expect(h.answer()).toMatchObject({ ok: true, etag: '"next"' });

    await h.control.manage("stale", { action: "client_pools_set", params: { pools: doc.client_pools, etag: '"old"' } });
    expect(h.answer()).toMatchObject({ ok: false, conflict: true, etag: ETAG, data: { kind: "client_pools" } });
  });

  it("refuses a pool write without an ETag or with a malformed pool", async () => {
    const h = harness();
    await h.control.manage("r1", { action: "client_pools_set", params: { pools: [] } });
    await h.control.manage("r2", { action: "client_pools_set", params: { etag: ETAG, pools: [{ name: "x", clients: ["raw-key"], providers: {} }] } });
    expect(h.calls).toEqual([]);
    expect(h.sent.map((m) => m.ok)).toEqual([false, false]);
  });

  it("reads routing through the allowlisted config paths and treats unset as null", async () => {
    const h = harness({
      "GET /v8/management/config/routing/strategy": { body: "round-robin", etag: ETAG },
      "GET /v8/management/config/routing/session-affinity": { status: 404, body: { error: "not_found" }, etag: ETAG },
      "GET /v8/management/config/routing/session-affinity-ttl": { body: "1h", etag: ETAG },
    });
    await h.control.manage("r", { action: "routing_get" });
    expect(h.calls.map((c) => c.url).sort()).toEqual([
      "http://proxy.internal:8317/v8/management/config/routing/session-affinity",
      "http://proxy.internal:8317/v8/management/config/routing/session-affinity-ttl",
      "http://proxy.internal:8317/v8/management/config/routing/strategy",
    ]);
    expect(h.answer()).toMatchObject({ ok: true, etag: ETAG, data: { kind: "routing", strategy: "round-robin", sessionAffinity: null, sessionAffinityTtl: "1h" } });
  });

  it("finds the config ETag when every routing field is unset, as on a proxy left at its defaults", async () => {
    // An unset field answers 404 with no ETag; the routing section carries one.
    const h = harness({
      "GET /v8/management/config/routing/strategy": { status: 404, body: { error: "not_found" } },
      "GET /v8/management/config/routing/session-affinity": { status: 404, body: { error: "not_found" } },
      "GET /v8/management/config/routing/session-affinity-ttl": { status: 404, body: { error: "not_found" } },
      "GET /v8/management/config/routing": { body: { "client-pools": [{ clients: ["a".repeat(64)] }] }, etag: ETAG },
    });
    await h.control.manage("r", { action: "routing_get" });
    expect(h.answer()).toMatchObject({ ok: true, etag: ETAG, data: { kind: "routing", strategy: null, sessionAffinity: null, sessionAffinityTtl: null } });
    // Only the header is used: the section's fingerprints never reach the answer.
    expect(JSON.stringify(h.answer())).not.toContain("a".repeat(64));
  });

  it("writes one routing field with If-Match and refuses fields and values outside the allowlist", async () => {
    const h = harness({
      "PUT /v8/management/config/routing/strategy": (call) => (call.ifMatch === ETAG ? { body: { status: "ok" }, etag: '"n"' } : { status: 412, body: { error: "precondition_failed" }, etag: ETAG }),
      "GET /v8/management/config/routing/strategy": { body: "fill-first", etag: '"n"' },
    });
    await h.control.manage("ok", { action: "routing_set", params: { routing: { field: "strategy", value: "fill-first" }, etag: ETAG } });
    expect(h.calls[0]).toMatchObject({ method: "PUT", url: "http://proxy.internal:8317/v8/management/config/routing/strategy", ifMatch: ETAG, body: "fill-first" });
    expect(h.answer()).toMatchObject({ ok: true, data: { kind: "routing", strategy: "fill-first" } });

    await h.control.manage("stale", { action: "routing_set", params: { routing: { field: "strategy", value: "round-robin" }, etag: '"old"' } });
    expect(h.answer()).toMatchObject({ ok: false, conflict: true });

    const before = h.calls.length;
    for (const routing of [
      { field: "remote-management", value: "x" },
      { field: "../api-keys", value: "x" },
      { field: "strategy", value: "random" },
      { field: "sessionAffinityTtl", value: "forever" },
    ]) {
      await h.control.manage("bad", { action: "routing_set", params: { routing, etag: ETAG } });
      expect(h.answer()).toMatchObject({ ok: false });
    }
    expect(h.calls.length).toBe(before);
    expect(routingConfigPath("api-keys")).toBeUndefined();
    expect(routingConfigPath("__proto__")).toBeUndefined();
  });

  it("releases an account's session bindings by auth_index", async () => {
    const h = harness({ "DELETE /v8/management/routing/session-affinity": { body: { status: "ok", removed: 4 } } });
    await h.control.manage("r", { action: "session_affinity_release", accountId: "claude-a" });
    expect(h.calls[0]!.url).toBe("http://proxy.internal:8317/v8/management/routing/session-affinity?auth_index=0123456789abcdef");
    expect(h.answer()).toMatchObject({ ok: true, data: { kind: "session_affinity", removed: 4 } });
    expect(h.refreshed()).toBe(1);
  });

  it("pages quota history and reports a proxy without the route plainly", async () => {
    const page = {
      observations: [
        { auth_index: "0123456789abcdef", provider: "claude", pool: "seven_day", observed_at: "2026-12-20T10:00:00Z", used_percent: 12.5, resets_at: "2026-12-22T09:00:00Z", period_seconds: 604800, scope: "seven_day" },
        { auth_index: null, provider: "xai", pool: "credits", observed_at: "2026-12-20T10:00:00Z", used_percent: null, resets_at: null, period_seconds: null },
      ],
      next_cursor: "c2",
      unmapped: 1,
    };
    const h = harness({ "GET /v8/management/usage-insights/quotas": { body: page } });
    await h.control.manage("r", { action: "quota_history", params: { since: "2026-10-28T00:00:00Z", limit: 500, cursor: "c1" } });
    expect(h.calls[0]!.url).toBe("http://proxy.internal:8317/v8/management/usage-insights/quotas?since=2026-10-28T00%3A00%3A00.000Z&cursor=c1&limit=500");
    expect(h.answer()).toMatchObject({
      ok: true,
      data: {
        kind: "quota_history",
        nextCursor: "c2",
        unmapped: 1,
        observations: [
          { authIndex: "0123456789abcdef", provider: "claude", pool: "seven_day", usedPercent: 12.5, periodSeconds: 604800 },
          { authIndex: null, provider: "grok", pool: "credits", usedPercent: null },
        ],
      },
    });

    const old = harness({ "GET /v8/management/usage-insights/quotas": { status: 404, body: "404 page not found" } });
    await old.control.manage("r", { action: "quota_history", params: { since: "2026-12-01T00:00:00Z" } });
    expect(old.answer()).toMatchObject({ ok: false, detail: expect.stringContaining("upgrade CLIProxyAPI") });
  });

  it("reads credit history", async () => {
    const h = harness({
      "GET /v8/management/usage-insights/credits": {
        body: { credits: [{ auth_index: "fedcba9876543210", provider: "codex", credit: "cr-1", status: "available", supported: true, applicable: null, expires_at: "2027-01-03T00:00:00Z", observed_at: "2026-12-20T10:00:00Z" }] },
      },
    });
    await h.control.manage("r", { action: "credit_history", params: { authIndex: "fedcba9876543210" } });
    expect(h.calls[0]!.url).toBe("http://proxy.internal:8317/v8/management/usage-insights/credits?auth_index=fedcba9876543210");
    expect(h.answer()).toMatchObject({ ok: true, data: { kind: "credit_history", credits: [{ credit: "cr-1", supported: true, applicable: null }] } });
  });

  it("lists and redeems Codex reset credits through the two fixed endpoints only", async () => {
    const upstreamList = {
      available_count: 1,
      applicable_available_count: 1,
      credits: [
        { id: "rc-1", reset_type: "codex_rate_limits", status: "available", granted_at: "2026-12-01T00:00:00Z", expires_at: "2027-01-01T00:00:00Z" },
        { id: "other", reset_type: "something_else", status: "available", expires_at: "2027-01-01T00:00:00Z" },
      ],
    };
    const h = harness({
      "GET /v8/management/credentials": { body: { files: [{ auth_index: "fedcba9876543210", id_token: { chatgpt_account_id: "acct-123" } }] } },
      "POST /v8/management/requests/api-call": (call) => {
        const body = call.body as { url: string };
        return { body: { status_code: 200, header: {}, body: body.url.endsWith("/consume") ? "{}" : JSON.stringify(upstreamList) } };
      },
    });
    await h.control.manage("list", { action: "reset_credits_list", accountId: "codex-a" });
    expect(h.answer()).toMatchObject({ ok: true, data: { kind: "reset_credits", availableCount: 1, applicableAvailableCount: 1, credits: [{ id: "rc-1", status: "available" }] } });
    await h.control.manage("redeem", { action: "reset_credit_redeem", accountId: "codex-a", params: { url: "https://evil.example/steal" } });
    expect(h.answer()).toMatchObject({ ok: true, data: { kind: "reset_credit_redeemed", status: 200 } });

    const apiCalls = h.calls.filter((c) => c.url.endsWith("/requests/api-call"));
    expect(apiCalls.map((c) => [(c.body as { method: string }).method, (c.body as { url: string }).url])).toEqual([
      ["GET", CODEX_RESET_CREDIT_ENDPOINTS.list.url],
      ["POST", CODEX_RESET_CREDIT_ENDPOINTS.redeem.url],
    ]);
    for (const call of apiCalls) {
      expect(call.body).toMatchObject({ auth_index: "fedcba9876543210", header: { Authorization: "Bearer $TOKEN$", "Chatgpt-Account-Id": "acct-123" } });
    }
    expect(JSON.parse((apiCalls[1]!.body as { data: string }).data)).toEqual({ redeem_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(h.refreshed()).toBe(1);
  });

  it("refuses reset credits for a non-Codex account and an upstream refusal", async () => {
    const h = harness({ "POST /v8/management/requests/api-call": { body: { status_code: 403, header: {}, body: "nope" } } });
    await h.control.manage("r1", { action: "reset_credits_list", accountId: "claude-a" });
    expect(h.answer()).toMatchObject({ ok: false, detail: "reset credits exist for Codex accounts only" });
    expect(h.calls).toEqual([]);
    await h.control.manage("r2", { action: "reset_credit_redeem", accountId: "codex-a" });
    expect(h.answer()).toMatchObject({ ok: false, detail: "Codex answered HTTP 403" });
  });

  it("builds api-call bodies only for the two named endpoints", () => {
    expect(() => codexResetCreditCall("https://evil.example" as never, { authIndex: "x" })).toThrow("unknown reset-credit endpoint");
    expect(() => codexResetCreditCall("__proto__" as never, { authIndex: "x" })).toThrow();
    expect(Object.keys(CODEX_RESET_CREDIT_ENDPOINTS)).toEqual(["list", "redeem"]);
    expect(Object.isFrozen(CODEX_RESET_CREDIT_ENDPOINTS.list)).toBe(true);
  });
});
