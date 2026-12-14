import { describe, expect, it } from "vitest";

import { buildProxyPanel } from "./proxy-panel-model";
import { proxySignInProviders, reduceProxySignIn, type ProxySignInPhase } from "./proxy-sign-in";
import type { HostSnapshotWire, ProxyAccountWire } from "./protocol";

const pendingStart = {
  type: "result" as const,
  ok: true,
  signIn: { step: "start" as const, status: "pending" as const, state: "st-1", url: "https://claude.ai/x", flow: "redirect" as const },
};

describe("reduceProxySignIn", () => {
  it("goes from starting to waiting with the URL the proxy returned", () => {
    let phase: ProxySignInPhase = reduceProxySignIn({ kind: "idle" }, { type: "start", provider: "claude" });
    expect(phase).toEqual({ kind: "starting", provider: "claude" });
    phase = reduceProxySignIn(phase, pendingStart);
    expect(phase).toEqual({
      kind: "waiting",
      provider: "claude",
      state: "st-1",
      url: "https://claude.ai/x",
      flow: "redirect",
      submitting: false,
    });
  });

  it("ends a start the proxy refused", () => {
    const phase = reduceProxySignIn({ kind: "starting", provider: "codex" }, { type: "result", ok: false, detail: "no key" });
    expect(phase).toEqual({ kind: "done", provider: "codex", ok: false, message: "no key" });
  });

  it("keeps waiting when a paste is refused or a poll fails, and says why", () => {
    const waiting = reduceProxySignIn(reduceProxySignIn({ kind: "idle" }, { type: "start", provider: "claude" }), pendingStart);
    const submitting = reduceProxySignIn(waiting, { type: "submit" });
    expect(submitting).toMatchObject({ kind: "waiting", submitting: true });
    const refused = reduceProxySignIn(submitting, { type: "result", ok: false, detail: "the proxy rejected that address" });
    expect(refused).toMatchObject({ kind: "waiting", submitting: false, note: "the proxy rejected that address" });
    const failed = reduceProxySignIn(refused, { type: "failed", detail: "Gateway unreachable" });
    expect(failed).toMatchObject({ kind: "waiting", note: "Gateway unreachable" });
  });

  it("acknowledges an accepted paste while the proxy finishes", () => {
    const waiting = reduceProxySignIn({ kind: "starting", provider: "claude" }, pendingStart);
    const next = reduceProxySignIn(waiting, {
      type: "result",
      ok: true,
      signIn: { step: "complete", status: "pending", state: "st-1" },
    });
    expect(next).toMatchObject({ kind: "waiting", note: expect.stringMatching(/accepted/) });
  });

  it("finishes on ok and on error, and goes idle on cancel", () => {
    const waiting = reduceProxySignIn({ kind: "starting", provider: "grok" }, pendingStart);
    expect(reduceProxySignIn(waiting, { type: "result", ok: true, signIn: { step: "status", status: "ok" } })).toEqual({
      kind: "done",
      provider: "grok",
      ok: true,
      message: "Grok account signed in. The proxy serves runs from it now.",
    });
    expect(
      reduceProxySignIn(waiting, { type: "result", ok: true, signIn: { step: "status", status: "error", detail: "wrong account" } }),
    ).toEqual({ kind: "done", provider: "grok", ok: false, message: "wrong account" });
    expect(reduceProxySignIn(waiting, { type: "result", ok: true, signIn: { step: "cancel", status: "cancelled" } })).toEqual({
      kind: "idle",
    });
  });

  it("ignores late answers once the sign-in is over", () => {
    const done: ProxySignInPhase = { kind: "done", provider: "claude", ok: true, message: "x" };
    expect(reduceProxySignIn(done, pendingStart)).toBe(done);
  });
});

describe("proxy panel sign-in and repair actions", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  function snapshot(accounts: ProxyAccountWire[] | undefined): HostSnapshotWire {
    return {
      schemaVersion: 1,
      hostId: "h",
      checkedAt: now.toISOString(),
      queueDepth: 0,
      providers: [],
      proxy: { origin: "http://p", reachable: true, checkedAt: now.toISOString(), ...(accounts ? { accounts } : {}) },
    } as unknown as HostSnapshotWire;
  }
  const account = (over: Partial<ProxyAccountWire>): ProxyAccountWire => ({
    id: "a",
    provider: "claude",
    label: "g…@x",
    status: "ready",
    requests24h: { success: 0, failed: 0 },
    ...over,
  });

  it("offers sign-in again only for an errored account the proxy can re-auth in place", () => {
    const panel = buildProxyPanel(
      snapshot([
        account({ id: "err", status: "error", ref: { authIndex: "i1", name: "a.json" } }),
        account({ id: "err-no-index", status: "error", ref: { name: "b.json" } }),
        account({ id: "err-cursor", provider: "cursor-agent", status: "error", ref: { authIndex: "i2" } }),
        account({ id: "ok", status: "ready", ref: { authIndex: "i3" } }),
      ]),
      now,
    )!;
    expect(Object.fromEntries(panel.accounts.map((a) => [a.id, a.canSignInAgain]))).toEqual({
      err: true,
      "err-no-index": false,
      "err-cursor": false,
      ok: false,
    });
  });

  it("offers a cooldown reset only while cooling down with an auth_index, and remove only with a file name", () => {
    const panel = buildProxyPanel(
      snapshot([
        account({ id: "cool", status: "cooldown", ref: { authIndex: "i1" } }),
        account({ id: "cool-no-index", status: "cooldown", ref: { name: "c.json" } }),
        account({ id: "off", status: "disabled", ref: { name: "d.json" } }),
      ]),
      now,
    )!;
    expect(panel.accounts.map((a) => [a.id, a.canResetCooldown, a.canRemove, a.canVerify])).toEqual([
      ["cool", true, false, true],
      ["cool-no-index", false, true, true],
      ["off", false, true, false],
    ]);
  });

  it("lists the providers an account can be added for, but only when accounts are listed", () => {
    expect(buildProxyPanel(snapshot([]), now)!.signInProviders).toEqual(proxySignInProviders());
    expect(proxySignInProviders().map((p) => p.provider)).toEqual(["claude", "codex", "grok", "kimi"]);
    expect(buildProxyPanel(snapshot(undefined), now)!.signInProviders).toEqual([]);
  });
});
