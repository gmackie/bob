import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostSnapshotWire, ProxySignInPhase } from "@bob/ws";

import { ProxyPanel } from "../proxy-panel";
import type { ProxySignInControls } from "../use-proxy-sign-in";

const now = new Date("2026-12-13T12:00:00.000Z");

function snapshot(proxy: HostSnapshotWire["proxy"]): HostSnapshotWire {
  return {
    schemaVersion: 1,
    hostId: "runner-a",
    daemonVersion: "1.0.0",
    queueDepth: 0,
    checkedAt: now.toISOString(),
    providers: [],
    ...(proxy ? { proxy } : {}),
  };
}

const proxy: HostSnapshotWire["proxy"] = {
  origin: "http://p",
  reachable: true,
  checkedAt: now.toISOString(),
  accounts: [
    { id: "broken", provider: "claude", label: "g…@x", status: "error", detail: "token expired", requests24h: { success: 0, failed: 3 }, ref: { name: "a.json", authIndex: "i1" } },
    { id: "cool", provider: "codex", label: "m…@x", status: "cooldown", cooldownUntil: "2026-12-13T13:00:00.000Z", requests24h: { success: 1, failed: 0 }, ref: { authIndex: "i2" } },
  ],
};

function controls(phase: ProxySignInPhase): ProxySignInControls {
  return { phase, start: () => {}, submitRedirect: () => {}, cancel: () => {}, dismiss: () => {} };
}

describe("ProxyPanel sign-in and repair", () => {
  it("offers Add account, Sign in again on the broken row, and the repair actions that fit", () => {
    const html = renderToStaticMarkup(
      <ProxyPanel now={now} snapshot={snapshot(proxy)} onAction={() => {}} signIn={controls({ kind: "idle" })} />,
    );
    expect(html).toContain('data-testid="proxy-add-account"');
    for (const provider of ["Claude", "Codex", "Grok", "Kimi"]) expect(html).toContain(`>${provider}</option>`);
    expect(html).toContain('data-testid="proxy-action-sign-in-broken"');
    expect(html).not.toContain('data-testid="proxy-action-sign-in-cool"');
    expect(html).toContain('data-testid="proxy-action-reset_cooldown-cool"');
    expect(html).not.toContain('data-testid="proxy-action-reset_cooldown-broken"');
    expect(html).toContain('data-testid="proxy-action-remove-broken"');
    expect(html).not.toContain('data-testid="proxy-action-remove-cool"');
    expect(html).toContain('data-testid="proxy-action-verify-cool"');
  });

  it("renders no sign-in controls without sign-in access", () => {
    const html = renderToStaticMarkup(<ProxyPanel now={now} snapshot={snapshot(proxy)} onAction={() => {}} />);
    expect(html).not.toContain("proxy-add-account");
    expect(html).not.toContain("Sign in again");
  });

  it("shows the sign-in page link and a paste box while waiting on a redirect flow", () => {
    const html = renderToStaticMarkup(
      <ProxyPanel
        now={now}
        snapshot={snapshot(proxy)}
        signIn={controls({ kind: "waiting", provider: "claude", state: "st-1", url: "https://claude.ai/oauth/authorize?x=1", flow: "redirect", submitting: false, note: "the proxy rejected that address" })}
      />,
    );
    expect(html).toContain('href="https://claude.ai/oauth/authorize?x=1"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("Open Claude sign-in page");
    expect(html).toContain("Paste the address the sign-in page ended on");
    expect(html).toContain("the proxy rejected that address");
    expect(html).toContain(">Cancel<");
  });

  it("has no paste box for a device-code flow", () => {
    const html = renderToStaticMarkup(
      <ProxyPanel
        now={now}
        snapshot={snapshot(proxy)}
        signIn={controls({ kind: "waiting", provider: "grok", state: "st-2", url: "https://accounts.x.ai/device", flow: "device", submitting: false })}
      />,
    );
    expect(html).toContain("Open Grok sign-in page");
    expect(html).not.toContain("Paste the address");
  });

  it("reports the outcome until dismissed", () => {
    const html = renderToStaticMarkup(
      <ProxyPanel
        now={now}
        snapshot={snapshot(proxy)}
        signIn={controls({ kind: "done", provider: "kimi", ok: true, message: "Kimi account signed in. The proxy serves runs from it now." })}
      />,
    );
    expect(html).toContain("Kimi account signed in.");
    expect(html).toContain(">Dismiss<");
  });
});
