import { describe, expect, it } from "vitest";

import { foldProxyAccounts, type ManagementAuthFile } from "./proxy-health";

// A credential list entry as the fork's GET /v8/management/credentials returns
// it (auth_files.go buildAuthFileEntryLocked + contract §3), fake values only.
const NOW = new Date("2026-12-20T12:00:00Z");

const recorded: ManagementAuthFile = {
  id: "codex-a.json",
  auth_index: "fedcba9876543210",
  name: "codex-a.json",
  type: "codex",
  provider: "codex",
  label: "",
  status: "active",
  status_message: "",
  disabled: false,
  unavailable: false,
  email: "someone@example.com",
  success: 1204,
  failed: 31,
  last_refresh: "2026-12-20T09:00:00.123456789Z",
  recent_requests: [
    { time: "2026-12-20T11:50:00Z", success: 4, failed: 1 },
    { time: "2026-12-20T11:40:00Z", success: 7, failed: 0 },
    { time: "garbage", success: 1, failed: 1 },
  ],
  cooldowns: [
    { scope: "credential", reason: "rate_limited", retry_at: "2026-12-20T12:10:00Z", remaining_seconds: 600, backoff_level: 2, http_status: 429 },
    { scope: "model", model_key: "gpt-5.5-codex", reason: "quota", retry_at: "2026-12-20T13:00:00Z", remaining_seconds: 3600, http_status: 503 },
    { scope: "model", model_key: "gpt-old", reason: "quota", retry_at: "2026-12-20T11:00:00Z", remaining_seconds: 0 },
  ],
  access_token_expires_at: "2026-12-21T09:00:00Z",
  next_refresh_after: "2026-12-21T06:00:00Z",
  renewal_state: "healthy",
  recovery_stage: "none",
  requires_sign_in: false,
  quota_blocked: false,
  refresh_error: { code: "invalid_grant", message: "refresh failed for someone@example.com with Bearer sk-abcdefghijklmnopqrstuvwx", http_status: 400 },
  last_inference_verified_at: "2026-12-20T08:00:00Z",
  id_token: {
    plan_type: "pro",
    chatgpt_subscription_active_start: "2026-11-01T00:00:00Z",
    chatgpt_subscription_active_until: 1798761600,
  },
  priority: 5,
  weight: 2,
  note: "bob runs",
  prefix: null,
  excluded_models: ["gpt-4o"],
  disable_cooling: false,
  proxy_url_set: true,
  header_names: ["X-Team", "X-Bad: value"],
  in_flight: 3,
  client_pools: ["bob-runs"],
};

describe("foldProxyAccounts keeps everything the proxy sends", () => {
  const [account] = foldProxyAccounts([recorded], NOW, { redact: (text) => text.replace(/\S+@\S+/g, "[email]").replace(/Bearer \S+/g, "Bearer [redacted]") });

  it("keeps the 10-minute request buckets, oldest first, and lifetime counters", () => {
    expect(account!.recentRequests).toEqual([
      { at: "2026-12-20T11:40:00.000Z", success: 7, failed: 0 },
      { at: "2026-12-20T11:50:00.000Z", success: 4, failed: 1 },
    ]);
    expect(account!.totals).toEqual({ success: 1204, failed: 31 });
    expect(account!.requests24h).toEqual({ success: 11, failed: 1 });
  });

  it("keeps every unexpired cooldown with scope, model, backoff and status", () => {
    expect(account!.status).toBe("cooldown");
    expect(account!.cooldownUntil).toBe("2026-12-20T13:00:00.000Z");
    expect(account!.cooldowns).toEqual([
      { scope: "credential", reason: "rate_limited", retryAt: "2026-12-20T12:10:00.000Z", backoffLevel: 2, httpStatus: 429 },
      { scope: "model", model: "gpt-5.5-codex", reason: "quota", retryAt: "2026-12-20T13:00:00.000Z", httpStatus: 503 },
    ]);
  });

  it("keeps the token lifecycle with the refresh error redacted", () => {
    expect(account!.token).toEqual({
      expiresAt: "2026-12-21T09:00:00.000Z",
      nextRefreshAt: "2026-12-21T06:00:00.000Z",
      renewalState: "healthy",
      recoveryStage: "none",
      requiresSignIn: false,
      quotaBlocked: false,
      refreshError: { code: "invalid_grant", httpStatus: 400, message: "refresh failed for [email] with Bearer [redacted]" },
      inferenceVerifiedAt: "2026-12-20T08:00:00.000Z",
    });
  });

  it("keeps plan and subscription dates, routing fields, pool membership and in-flight", () => {
    expect(account!.plan).toEqual({
      planType: "pro",
      subscriptionActiveStart: "2026-11-01T00:00:00.000Z",
      subscriptionActiveUntil: "2027-01-01T00:00:00.000Z",
    });
    expect(account!.routing).toEqual({
      priority: 5,
      weight: 2,
      note: "bob runs",
      prefix: null,
      excludedModels: ["gpt-4o"],
      disableCooling: false,
      proxyUrlSet: true,
      headerNames: ["X-Team"],
      clientPools: ["bob-runs"],
    });
    expect(account!.inFlight).toBe(3);
  });

  it("never carries an email, a token or the raw refresh message", () => {
    const wire = JSON.stringify(account);
    expect(wire).not.toContain("someone@example.com");
    expect(wire).not.toContain("sk-abcdefghijklmnop");
    expect(wire).not.toContain("value");
  });

  it("drops free text it cannot redact, and older proxies' entries still fold", () => {
    const [bare] = foldProxyAccounts([recorded], NOW);
    expect(bare!.token!.refreshError).toEqual({ code: "invalid_grant", httpStatus: 400 });
    const [old] = foldProxyAccounts([{ id: "c.json", provider: "claude", status: "active", recent_requests: [] }], NOW);
    expect(old).toEqual({ id: "c.json", provider: "claude", label: "c.json", status: "ready", requests24h: { success: 0, failed: 0 } });
  });
});
