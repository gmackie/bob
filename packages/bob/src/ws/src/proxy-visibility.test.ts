import { describe, expect, it } from "vitest";

import { deriveProxyAlertState, diffProxyAlerts, recordProxyAlerts, SIGN_IN_ALERT_AFTER_MS, type ProxyAlertState } from "./proxy-alerts";
import { buildProviderUsageSeries, buildProxyPanel, isNewerRelease } from "./proxy-panel-model";
import type { HostSnapshotWire, ProxyAccountWire, ProxySnapshotWire } from "./protocol";

function snapshot(at: Date, proxy: Partial<ProxySnapshotWire>, accounts?: ProxyAccountWire[]): HostSnapshotWire {
  return {
    schemaVersion: 1,
    hostId: "h",
    checkedAt: at.toISOString(),
    queueDepth: 0,
    providers: [],
    proxy: { origin: "http://p", reachable: true, checkedAt: at.toISOString(), ...(accounts ? { accounts } : {}), ...proxy },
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

describe("account needs sign-in alert", () => {
  const t0 = new Date("2026-12-13T12:00:00.000Z");
  const later = (ms: number) => new Date(t0.getTime() + ms);
  const accounts = [
    account({ id: "ok", status: "ready", ref: { authIndex: "i0" } }),
    account({ id: "broken", status: "error", ref: { authIndex: "i1" } }),
  ];

  function tick(previous: ProxyAlertState | undefined, at: Date, list = accounts) {
    const next = deriveProxyAlertState(snapshot(at, {}, list), at, previous);
    const alerts = diffProxyAlerts(previous, next, at);
    return { alerts, state: recordProxyAlerts(next, alerts, at) };
  }

  it("waits 15 minutes, pushes once, and starts over after the account recovers", () => {
    let step = tick(undefined, t0);
    expect(step.alerts).toEqual([]);
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS - 1_000));
    expect(step.alerts).toEqual([]);
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS));
    expect(step.alerts).toEqual([
      expect.objectContaining({ type: "proxy_account_needs_sign_in", accountId: "broken", provider: "claude", title: "Claude account g…@x needs signing in again" }),
    ]);
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS + 60_000));
    expect(step.alerts).toEqual([]);

    // Recovers, then breaks again: a new episode with its own wait.
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS + 120_000), [accounts[0]!, account({ id: "broken", status: "ready", ref: { authIndex: "i1" } })]);
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS + 180_000));
    expect(step.alerts).toEqual([]);
    step = tick(step.state, later(2 * SIGN_IN_ALERT_AFTER_MS + 180_000));
    expect(step.alerts.map((a) => a.type)).toEqual(["proxy_account_needs_sign_in"]);
  });

  it("does not push again for a provider already reported as having no ready account", () => {
    const only = [account({ id: "broken", status: "error", ref: { authIndex: "i1" } })];
    let step = tick(undefined, t0, only);
    expect(step.alerts.map((a) => a.type)).toEqual(["provider_no_ready_accounts"]);
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS), only);
    expect(step.alerts).toEqual([]);
  });

  it("ignores accounts Bob cannot sign in again", () => {
    const list = [account({ id: "ok" }), account({ id: "no-index", status: "error", ref: { name: "x.json" } })];
    let step = tick(undefined, t0, list);
    step = tick(step.state, later(SIGN_IN_ALERT_AFTER_MS), list);
    expect(step.alerts).toEqual([]);
  });
});

describe("buildProviderUsageSeries", () => {
  const now = new Date("2026-12-13T12:30:00.000Z");
  it("buckets requests per provider into the last 24 hours, Bob's share apart", () => {
    const series = buildProviderUsageSeries(
      [
        { hour: "2026-12-13T12:00:00.000Z", provider: "claude", source: "bob", requests: 5, failed: 1 },
        { hour: "2026-12-13T12:00:00.000Z", provider: "claude", source: "interactive", requests: 3, failed: 0 },
        { hour: "2026-12-12T13:00:00.000Z", provider: "claude", source: "bob", requests: 2, failed: 0 },
        { hour: "2026-12-12T12:00:00.000Z", provider: "claude", source: "bob", requests: 100, failed: 0 },
        { hour: "2026-12-13T11:00:00.000Z", provider: "codex", source: "bob", requests: 1, failed: 0 },
        { hour: "not a date", provider: "codex", source: "bob", requests: 9, failed: 0 },
      ],
      now,
    );
    expect(series.map((s) => [s.provider, s.total])).toEqual([
      ["claude", 10],
      ["codex", 1],
    ]);
    const claude = series[0]!;
    expect(claude.requests).toHaveLength(24);
    expect(claude.requests[23]).toBe(8);
    expect(claude.bob[23]).toBe(5);
    expect(claude.failed[23]).toBe(1);
    expect(claude.requests[0]).toBe(2);
  });
});

describe("proxy panel version and load", () => {
  const now = new Date("2026-12-13T12:00:00.000Z");
  it("names the version, a newer release, requests in flight and models per provider", () => {
    const panel = buildProxyPanel(
      snapshot(now, {
        version: "v6.9.1",
        latestVersion: "v6.10.0",
        inFlight: { total: 4, byProvider: { claude: 4 } },
        models: { claude: ["claude-opus-5-5", "claude-sonnet-5-5"] },
      }, [account({})]),
      now,
    )!;
    expect(panel.versionLabel).toBe("v6.9.1");
    expect(panel.updateLabel).toBe("v6.10.0 available");
    expect(panel.inFlightLabel).toBe("4 in flight");
    expect(panel.providers[0]!.models).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  });

  it("claims no update for the same, an older, or an unreadable release", () => {
    expect(isNewerRelease("v6.9.1", "v6.9.1")).toBe(false);
    expect(isNewerRelease("v6.9.0", "v6.9.1")).toBe(false);
    expect(isNewerRelease("latest", "v6.9.1")).toBe(false);
    expect(isNewerRelease("v6.10", "6.9.12")).toBe(true);
    const panel = buildProxyPanel(snapshot(now, { version: "dev", latestVersion: "v6.10.0" }, [account({})]), now)!;
    expect(panel.updateLabel).toBeNull();
  });
});
