import { describe, expect, it } from "vitest";

import { controlAuditEvent } from "./account-audit";
import { parseProxyManageBody } from "./proxy-manage";

const WS = "11111111-1111-4111-8111-111111111111";
const FP = "b".repeat(64);

describe("parseProxyManageBody", () => {
  it("accepts an allowlisted action and rebuilds its parameters from known fields", () => {
    const parsed = parseProxyManageBody({
      workspaceId: WS,
      requestId: "req-12345678",
      action: "credential_fields_set",
      accountId: "claude-a.json",
      actorUserId: "user-1",
      params: { fields: { priority: 3, prefix: "bob", headers: { a: "b" } }, url: "https://evil.example" },
    });
    expect(parsed).toEqual({
      workspaceId: WS,
      actorUserId: "user-1",
      message: { type: "proxy_manage", requestId: "req-12345678", action: "credential_fields_set", accountId: "claude-a.json", params: { fields: { priority: 3 } } },
    });
  });

  it("refuses unknown actions, missing accounts, config paths and unchecked writes", () => {
    const base = { workspaceId: WS, requestId: "req-12345678" };
    expect(parseProxyManageBody({ ...base, action: "api_call" })).toEqual({ error: "Unknown action" });
    expect(parseProxyManageBody({ ...base, action: "credential_download" })).toEqual({ error: "Unknown action" });
    expect(parseProxyManageBody({ ...base, action: "reset_credit_redeem" })).toEqual({ error: "accountId is required for this action" });
    expect(parseProxyManageBody({ ...base, action: "routing_set", params: { routing: { field: "routing/strategy", value: "fill-first" }, etag: '"e"' } })).toMatchObject({ error: expect.stringContaining("routing field") });
    expect(parseProxyManageBody({ ...base, action: "routing_set", params: { routing: { field: "strategy", value: "fill-first" } } })).toMatchObject({ error: expect.stringContaining("etag") });
    expect(parseProxyManageBody({ ...base, action: "client_pools_set", params: { etag: '"e"', pools: [{ name: "a", clients: [FP], providers: {} }, { name: "b", clients: [FP], providers: {} }] } })).toMatchObject({ error: expect.stringContaining("one pool") });
    expect(parseProxyManageBody({ ...base, action: "quota_history", params: {} })).toMatchObject({ error: expect.stringContaining("since") });
    expect(parseProxyManageBody({ action: "routing_get" })).toEqual({ error: "Missing workspaceId or requestId" });
  });

  it("drops an accountId on a proxy-wide action", () => {
    const parsed = parseProxyManageBody({ workspaceId: WS, requestId: "req-12345678", action: "routing_get", accountId: "x" });
    expect(parsed).toMatchObject({ message: { type: "proxy_manage", action: "routing_get" } });
    expect((parsed as unknown as { message: Record<string, unknown> }).message.accountId).toBeUndefined();
  });
});

describe("controlAuditEvent", () => {
  const snapshot = {
    schemaVersion: 1,
    hostId: "labnuc",
    daemonVersion: "dev",
    queueDepth: 0,
    checkedAt: "2026-12-20T12:00:00Z",
    providers: [],
    proxy: {
      origin: "http://proxy.internal:8317",
      reachable: true,
      checkedAt: "2026-12-20T12:00:00Z",
      accounts: [{ id: "claude-a.json", provider: "claude", label: "a…@x", status: "ready", requests24h: { success: 0, failed: 0 }, ref: { authIndex: "0123456789abcdef" }, routing: { priority: 1 } }],
    },
  } as never;

  it("records who changed which routing fields, before and after", () => {
    const event = controlAuditEvent({ workspaceId: WS, hostId: "labnuc", snapshot, action: "credential_fields_set", accountId: "claude-a.json", actor: "user-1", params: { fields: { priority: 5, weight: null } }, ok: true });
    expect(event).toEqual({
      workspaceId: WS,
      hostId: "labnuc",
      accountId: "claude-a.json",
      authIndex: "0123456789abcdef",
      provider: "claude",
      kind: "control",
      actor: "user-1",
      before: { priority: 1, weight: null },
      after: { action: "credential_fields_set", ok: true, priority: 5, weight: null },
      detail: "credential_fields_set",
    });
  });

  it("files proxy-wide changes under provider proxy, with pool sizes rather than fingerprints", () => {
    const event = controlAuditEvent({
      workspaceId: WS,
      hostId: "labnuc",
      action: "client_pools_set",
      actor: "user-1",
      params: { pools: [{ name: "bob-runs", clients: [FP], fallback: "any", providers: { claude: ["0123456789abcdef"] } }], etag: '"e"' },
      ok: false,
      detail: "the pools changed since you read them",
    });
    expect(event).toMatchObject({ provider: "proxy", authIndex: null, accountId: null, after: { pools: [{ name: "bob-runs", clients: 1, fallback: "any" }] }, detail: "the pools changed since you read them" });
    expect(JSON.stringify(event)).not.toContain(FP);
  });
});
