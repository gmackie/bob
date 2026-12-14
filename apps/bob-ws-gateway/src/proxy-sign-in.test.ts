import { describe, expect, it } from "vitest";

import { parseProxySignInBody } from "./proxy-sign-in.js";

describe("parseProxySignInBody", () => {
  const base = { workspaceId: "ws-1", requestId: "req-12345678" };

  it("accepts a start for a provider or for an existing account", () => {
    expect(parseProxySignInBody({ ...base, step: "start", provider: "claude" })).toEqual({
      workspaceId: "ws-1",
      message: { type: "proxy_sign_in", requestId: "req-12345678", step: "start", provider: "claude" },
    });
    expect(parseProxySignInBody({ ...base, step: "start", accountId: "acct-1" })).toMatchObject({
      message: { step: "start", accountId: "acct-1" },
    });
  });

  it("refuses a start that names neither", () => {
    expect(parseProxySignInBody({ ...base, step: "start" })).toEqual({ error: "start needs a provider or an accountId" });
  });

  it("needs the state for every later step, and the redirect to complete", () => {
    expect(parseProxySignInBody({ ...base, step: "status" })).toEqual({ error: "state is required for this step" });
    expect(parseProxySignInBody({ ...base, step: "complete", state: "st-1" })).toEqual({
      error: "redirectUrl is required to complete a sign-in",
    });
    expect(parseProxySignInBody({ ...base, step: "complete", state: "st-1", redirectUrl: "http://localhost/cb?code=x" })).toMatchObject({
      message: { step: "complete", state: "st-1", redirectUrl: "http://localhost/cb?code=x" },
    });
    expect(parseProxySignInBody({ ...base, step: "cancel", state: "st-1" })).toMatchObject({ message: { step: "cancel", state: "st-1" } });
  });

  it("drops fields a step does not use", () => {
    const parsed = parseProxySignInBody({ ...base, step: "status", state: "st-1", redirectUrl: "http://x", provider: "claude" });
    expect(parsed).toEqual({ workspaceId: "ws-1", message: { type: "proxy_sign_in", requestId: "req-12345678", step: "status", state: "st-1" } });
  });

  it("refuses unknown steps, missing ids and oversized values", () => {
    expect(parseProxySignInBody({ ...base, step: "steal" })).toEqual({ error: "Unknown step" });
    expect(parseProxySignInBody({ step: "start", provider: "claude" })).toEqual({ error: "Missing workspaceId or requestId" });
    expect(parseProxySignInBody(null)).toEqual({ error: "Missing workspaceId or requestId" });
    expect(parseProxySignInBody({ ...base, step: "status", state: "x".repeat(600) })).toEqual({ error: "state is required for this step" });
  });
});
