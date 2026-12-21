import { describe, expect, it } from "vitest";

import { accountEventState, diffAccountEventState, quotaBand, readAccountEventState, settleAccountEventState, type AccountEventState } from "./account-events";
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

/** Heartbeats in order, each settled against the stored state, as the gateway does. */
function replay(states: AccountEventState[]): string[][] {
  let stored: AccountEventState | undefined;
  const out: string[][] = [];
  for (const next of states) {
    if (!stored) {
      stored = next;
      out.push([]);
      continue;
    }
    const before = readAccountEventState(JSON.parse(JSON.stringify(stored)));
    if (!before) throw new Error("unreadable state");
    const settled = settleAccountEventState(before, next);
    out.push(diffAccountEventState(before, settled).map((t) => (t.kind === "quota_threshold" ? `${t.kind}:${String(t.after?.band)}` : t.kind)));
    stored = settled;
  }
  return out;
}

const NOW = new Date("2026-12-21T12:00:00.000Z");
const H = 3_600_000;
const weekly = (usedPercent: number, resetsAt = "2026-12-25T00:00:00.000Z"): ProxyAccountWire => ({
  ...base,
  meters: [{ window: "weekly", windowMinutes: 10_080, usedPercent, resetsAt, observedAt: NOW.toISOString() }],
});

describe("weekly quota thresholds", () => {
  it("names the band a reading reaches", () => {
    expect([0, 79.9, 80, 94, 95, 100].map(quotaBand)).toEqual([0, 0, 80, 80, 95, 95]);
  });

  it("pushes each threshold once, and holds a band through a wobble", () => {
    const states = [70, 81, 82, 79, 80.5, 96, 97].map((p) => accountEventState(weekly(p), NOW));
    expect(replay(states)).toEqual([[], ["quota_threshold:80"], [], [], [], ["quota_threshold:95"], []]);
  });

  it("re-arms once use falls well below the band, or the window resets", () => {
    const fell = [85, 70, 81].map((p) => accountEventState(weekly(p), NOW));
    expect(replay(fell)).toEqual([[], [], ["quota_threshold:80"]]);
    const reset = [accountEventState(weekly(90), NOW), accountEventState(weekly(88, "2027-01-01T00:00:00.000Z"), NOW)];
    expect(replay(reset)).toEqual([[], ["quota_threshold:80"]]);
  });

  it("does not take a reset time that drifts by seconds for a new window", () => {
    // Codex sends seconds-until-reset, so the same window's resetsAt moves a little each reading.
    const drift = [85, 86, 87].map((p, i) => accountEventState(weekly(p, new Date(Date.parse("2026-12-25T00:00:00.000Z") + i * 1_500).toISOString()), NOW));
    expect(replay(drift)).toEqual([[], [], []]);
  });

  it("keeps a window's band through a heartbeat that carries no meters", () => {
    // After a proxy restart the captured headers are empty until the next request.
    const states = [accountEventState(weekly(70), NOW), accountEventState(weekly(90), NOW), accountEventState(base, NOW), accountEventState(weekly(90), NOW)];
    expect(replay(states)).toEqual([[], ["quota_threshold:80"], [], []]);
  });

  it("covers per-model weekly meters and ignores the 5-hour window", () => {
    const fable = (p: number): ProxyAccountWire => ({
      ...base,
      meters: [{ window: "5h", windowMinutes: 300, usedPercent: 99, observedAt: NOW.toISOString() }],
      modelMeters: { "claude-fable": [{ window: "weekly", windowMinutes: 10_080, usedPercent: p, observedAt: NOW.toISOString() }] },
    });
    expect(replay([fable(10), fable(81)].map((a) => accountEventState(a, NOW)))).toEqual([[], ["quota_threshold:80"]]);
  });

  it("has no baseline in a state an older gateway stored, so a deploy pushes nothing", () => {
    const old = JSON.parse(JSON.stringify(accountEventState(base, NOW))) as Record<string, unknown>;
    delete old.quota;
    const before = readAccountEventState(old);
    if (!before) throw new Error("unreadable");
    const after = settleAccountEventState(before, accountEventState(weekly(97), NOW));
    expect(diffAccountEventState(before, after).map((t) => t.kind)).toEqual([]);
    // From then on there is a baseline, and an unchanged band stays quiet.
    expect(replay([after, accountEventState(weekly(97), NOW)])).toEqual([[], []]);
  });
});

describe("token expiry", () => {
  const token = (expiresInH: number, renewalState: string): ProxyAccountWire => ({
    ...base,
    token: { expiresAt: new Date(NOW.getTime() + expiresInH * H).toISOString(), renewalState },
  });
  const at = (hoursLater: number) => new Date(NOW.getTime() + hoursLater * H);

  it("pushes once when a long-lived, never-renewed token gets within a day of expiry", () => {
    const states = [0, 100, 150, 160].map((h) => accountEventState(token(168, "awaiting_first_renewal"), at(h)));
    expect(replay(states)).toEqual([[], [], ["token_expiring"], []]);
  });

  it("stays quiet for a short-lived token that renews on schedule, and for a verified renewal", () => {
    // Claude's few-hour tokens: never seen a day ahead, so never armed.
    expect(replay([0, 1, 2].map((h) => accountEventState(token(4, "awaiting_first_renewal"), at(h))))).toEqual([[], [], []]);
    expect(replay([0, 150].map((h) => accountEventState(token(168, "renewal_verified"), at(h))))).toEqual([[], []]);
  });

  it("pushes once per token even when the renewal state flickers", () => {
    const states = [
      accountEventState(token(168, "retry_scheduled"), at(0)),
      accountEventState(token(168, "retry_scheduled"), at(150)),
      accountEventState(token(168, "renewal_verified"), at(151)),
      accountEventState(token(168, "retry_scheduled"), at(152)),
    ];
    expect(replay(states)).toEqual([[], ["token_expiring"], [], []]);
  });

  it("warns while retrying a failed renewal, and starts over for a new token", () => {
    const failing = [0, 150].map((h) => accountEventState(token(168, "retry_scheduled"), at(h)));
    expect(replay(failing)).toEqual([[], ["token_expiring"]]);
    // A renewed token (new expiry) is not armed until seen a day ahead.
    const renewed = [accountEventState(token(168, "retry_scheduled"), at(150)), accountEventState(token(170, "awaiting_first_renewal"), at(150))];
    expect(replay(renewed)).toEqual([[], []]);
  });
});
