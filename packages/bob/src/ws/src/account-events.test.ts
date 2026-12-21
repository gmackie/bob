import { describe, expect, it } from "vitest";

import { accountEventState, diffAccountEventState, readAccountEventState } from "./account-events";
import type { ProxyAccountWire } from "./protocol";

const base: ProxyAccountWire = { id: "c", provider: "codex", label: "c…@x", status: "ready", requests24h: { success: 0, failed: 0 }, lastRefreshAt: "2026-12-20T08:00:00.000Z" };
const kinds = (before: ProxyAccountWire, after: ProxyAccountWire) => diffAccountEventState(accountEventState(before), accountEventState(after)).map((t) => t.kind);

describe("account history transitions", () => {
  it("writes nothing for an unchanged heartbeat", () => {
    expect(kinds(base, { ...base })).toEqual([]);
  });

  it("names a disable and an enable once, not also as a status change", () => {
    expect(kinds(base, { ...base, status: "disabled" })).toEqual(["disabled"]);
    expect(kinds({ ...base, status: "disabled" }, base)).toEqual(["enabled"]);
  });

  it("reports cooldowns starting and clearing per scope and model, without a duplicate status event", () => {
    const cooling: ProxyAccountWire = {
      ...base,
      status: "cooldown",
      cooldowns: [
        { scope: "credential", retryAt: "2026-12-20T12:10:00.000Z", httpStatus: 429, backoffLevel: 1 },
        { scope: "model", model: "gpt-5.5-codex", retryAt: "2026-12-20T13:00:00.000Z" },
      ],
    };
    expect(kinds(base, cooling)).toEqual(["cooldown_started", "cooldown_started"]);
    expect(kinds(cooling, base)).toEqual(["cooldown_cleared", "cooldown_cleared"]);
    // Started again at a higher backoff: a new cooldown, not a continuation.
    const again: ProxyAccountWire = { ...cooling, cooldowns: [{ scope: "credential", retryAt: "2026-12-20T12:40:00.000Z", httpStatus: 429, backoffLevel: 2 }, cooling.cooldowns![1]!] };
    expect(kinds(cooling, again)).toEqual(["cooldown_started"]);
    // Older daemons report only the latest cooldown.
    expect(kinds(base, { ...base, status: "cooldown", cooldownUntil: "2026-12-20T12:10:00.000Z" })).toEqual(["cooldown_started"]);
  });

  it("reports other status changes, refreshes, refresh failures and sign-in", () => {
    expect(kinds(base, { ...base, status: "error" })).toEqual(["status"]);
    expect(kinds(base, { ...base, lastRefreshAt: "2026-12-20T09:00:00.000Z" })).toEqual(["refreshed"]);
    expect(kinds(base, { ...base, token: { refreshError: { code: "invalid_grant" } } })).toEqual(["refresh_failed"]);
    expect(kinds(base, { ...base, token: { requiresSignIn: true } })).toEqual(["sign_in_required"]);
    expect(kinds({ ...base, token: { requiresSignIn: true } }, base)).toEqual(["signed_in"]);
  });

  it("reads a stored state back and refuses one it cannot read", () => {
    const state = accountEventState({ ...base, status: "cooldown", cooldownUntil: "2026-12-20T12:10:00.000Z" });
    expect(readAccountEventState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(readAccountEventState(null)).toBeUndefined();
    expect(readAccountEventState({ cooldowns: {} })).toBeUndefined();
  });
});
