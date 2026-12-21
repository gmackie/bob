import { describe, expect, it } from "vitest";

import type { HostSnapshotWire, ProxySnapshotWire } from "./protocol";
import { deriveProxyAlertState, diffProxyAlerts, summarizeClientPools, type ProxyAlertState } from "./proxy-alerts";

// Two things about the proxy stop every run: it is unreachable, or a provider
// has no ready account. Each is worth one push when it starts, not one per
// heartbeat, and nothing when it ends — the panel going green is the message.

const now = new Date("2026-09-20T12:00:00.000Z");

function snapshot(proxy: ProxySnapshotWire | undefined, checkedAt = now.toISOString()): HostSnapshotWire {
  return {
    schemaVersion: 1,
    hostId: "runner-a",
    daemonVersion: "1.0.0",
    queueDepth: 0,
    checkedAt,
    providers: [],
    ...(proxy ? { proxy } : {}),
  };
}

const account = (id: string, provider: string, status: "ready" | "cooldown" | "disabled" | "error") => ({
  id,
  provider,
  label: "g…@x",
  status,
  requests24h: { success: 0, failed: 0 },
});

describe("deriveProxyAlertState", () => {
  it("is quiet for a host without a proxy, and for a healthy proxy", () => {
    expect(deriveProxyAlertState(snapshot(undefined), now)).toEqual({ unreachable: false, providersWithoutReadyAccount: [] });
    expect(
      deriveProxyAlertState(
        snapshot({ origin: "http://p", reachable: true, checkedAt: now.toISOString(), accounts: [account("a", "claude", "ready")] }),
        now,
      ),
    ).toEqual({ unreachable: false, providersWithoutReadyAccount: [] });
  });

  it("names the providers with no ready account, sorted", () => {
    const state = deriveProxyAlertState(
      snapshot({
        origin: "http://p",
        reachable: true,
        checkedAt: now.toISOString(),
        accounts: [account("a", "codex", "cooldown"), account("b", "claude", "error"), account("c", "grok", "ready")],
      }),
      now,
    );
    expect(state).toEqual({ unreachable: false, providersWithoutReadyAccount: ["claude", "codex"] });
  });

  it("reports an unreachable proxy without also blaming every provider", () => {
    // When the proxy is down the account list is stale or absent; one alert,
    // not one per provider.
    const state = deriveProxyAlertState(
      snapshot({ origin: "http://p", reachable: false, checkedAt: now.toISOString() }),
      now,
    );
    expect(state).toEqual({ unreachable: true, providersWithoutReadyAccount: [] });
  });

  it("treats a stale host snapshot as quiet — an old outage is not evidence of one now", () => {
    const state = deriveProxyAlertState(
      snapshot({ origin: "http://p", reachable: false, checkedAt: now.toISOString() }, "2026-09-20T11:50:00.000Z"),
      now,
    );
    expect(state).toEqual({ unreachable: false, providersWithoutReadyAccount: [] });
  });
});

describe("diffProxyAlerts", () => {
  const quiet: ProxyAlertState = { unreachable: false, providersWithoutReadyAccount: [] };

  it("alerts once when the proxy becomes unreachable, and not again while it stays so", () => {
    const down: ProxyAlertState = { unreachable: true, providersWithoutReadyAccount: [] };
    const first = diffProxyAlerts(quiet, down);
    expect(first).toEqual([
      {
        type: "proxy_unreachable",
        title: "Inference proxy unreachable",
        body: "No run can be served until the proxy is back. Open Nodes to check it.",
      },
    ]);
    expect(diffProxyAlerts(down, down)).toEqual([]);
  });

  it("alerts per provider that newly has no ready account", () => {
    const next: ProxyAlertState = { unreachable: false, providersWithoutReadyAccount: ["claude", "codex"] };
    expect(diffProxyAlerts({ unreachable: false, providersWithoutReadyAccount: ["codex"] }, next)).toEqual([
      {
        type: "provider_no_ready_accounts",
        provider: "claude",
        title: "Claude has no ready account on the proxy",
        body: "Runs on Claude will fail until an account is enabled, refreshed, signed in again, or its cooldown lifts.",
      },
    ]);
  });

  it("treats the first observation as a transition from quiet", () => {
    expect(diffProxyAlerts(undefined, { unreachable: true, providersWithoutReadyAccount: [] })).toHaveLength(1);
    expect(diffProxyAlerts(undefined, quiet)).toEqual([]);
  });

  it("says nothing on recovery — the panel going green is the message", () => {
    expect(diffProxyAlerts({ unreachable: true, providersWithoutReadyAccount: ["claude"] }, quiet)).toEqual([]);
  });
});

describe("Bob's pools", () => {
  const indexed = (id: string, provider: string, status: "ready" | "cooldown" | "disabled" | "error", authIndex: string) => ({ ...account(id, provider, status), ref: { authIndex } });
  const proxy = (accounts: ReturnType<typeof indexed>[], pools: ProxySnapshotWire["pools"]): HostSnapshotWire =>
    snapshot({ origin: "http://p", reachable: true, checkedAt: now.toISOString(), accounts, pools });
  const A = "00aa11bb22cc33dd";
  const B = "1122334455667788";
  const bReady = indexed("b", "claude", "ready", B);
  const healthy = [indexed("a", "claude", "ready", A), bReady];
  const bobOnA: ProxySnapshotWire["pools"] = [{ caller: "bob", fallback: "deny", providers: { claude: [A] } }];

  it("pushes once when a pool's only account stops serving, saying what happens to the requests", () => {
    const quiet = deriveProxyAlertState(proxy(healthy, bobOnA), now);
    expect(quiet.poolsWithoutUsableAccount).toEqual({});
    const cooling = deriveProxyAlertState(proxy([indexed("a", "claude", "cooldown", A), bReady], bobOnA), now, quiet);
    const alerts = diffProxyAlerts(quiet, cooling, now);
    expect(alerts.map((a) => [a.type, a.title, a.href, a.url])).toEqual([["proxy_pool_unavailable", "No usable Claude account for Bob runs", "/providers", "/providers/claude"]]);
    expect(alerts[0]?.body).toBe("Every Claude account in the pool is cooling down, disabled or in error. Requests fail (HTTP 503) until an account in it recovers or the pool changes. Open Providers to change the pool.");
    // Still cooling: nothing new.
    expect(diffProxyAlerts(cooling, deriveProxyAlertState(proxy([indexed("a", "claude", "cooldown", A), bReady], bobOnA), now, cooling), now)).toEqual([]);
  });

  it("does not repeat a pool push after a heartbeat that could not read the pools, or an unreachable spell", () => {
    const cooling = proxy([indexed("a", "claude", "cooldown", A), bReady], bobOnA);
    const quiet = deriveProxyAlertState(proxy(healthy, bobOnA), now);
    const first = deriveProxyAlertState(cooling, now, quiet);
    expect(diffProxyAlerts(quiet, first, now).map((a) => a.type)).toEqual(["proxy_pool_unavailable"]);
    // The pools read timed out: no `pools` on this heartbeat.
    const blind = deriveProxyAlertState(proxy([indexed("a", "claude", "cooldown", A), bReady], undefined), now, first);
    expect(diffProxyAlerts(first, blind, now)).toEqual([]);
    const again = deriveProxyAlertState(cooling, now, blind);
    expect(diffProxyAlerts(blind, again, now)).toEqual([]);
    // Unreachable for a while, then back with the pool still empty.
    const down = deriveProxyAlertState(snapshot({ origin: "http://p", reachable: false, checkedAt: now.toISOString() }), now, again);
    const back = deriveProxyAlertState(cooling, now, down);
    expect(diffProxyAlerts(down, back, now).map((a) => a.type)).toEqual([]);
  });

  it("says a pool is empty when it lists no account the proxy has, and that an `any` pool falls back", () => {
    const quiet = deriveProxyAlertState(proxy(healthy, []), now);
    const empty = deriveProxyAlertState(proxy(healthy, [{ caller: "everyone", fallback: "any", providers: { claude: ["ffffffffffffffff"] } }]), now, quiet);
    const [alert] = diffProxyAlerts(quiet, empty, now);
    expect(alert?.title).toBe("No usable Claude account for everyone else");
    expect(alert?.body).toBe("The pool lists no account the proxy has. Requests fall back to any Claude account, so they run outside the pool. Open Providers to change the pool.");
  });

  it("records a baseline after a restart instead of repeating, and leaves a provider with no ready account to that alert", () => {
    const cooling = proxy([indexed("a", "claude", "cooldown", A), bReady], bobOnA);
    // No previous state: a gateway that just started.
    expect(diffProxyAlerts(undefined, deriveProxyAlertState(cooling, now), now).map((a) => a.type)).toEqual([]);
    const quiet = deriveProxyAlertState(proxy(healthy, bobOnA), now);
    const allDown = deriveProxyAlertState(proxy([indexed("a", "claude", "cooldown", A), indexed("b", "claude", "error", B)], bobOnA), now, quiet);
    expect(diffProxyAlerts(quiet, allDown, now).map((a) => a.type)).toEqual(["provider_no_ready_accounts"]);
  });

  it("summarises pools by caller for the heartbeat, first match wins, with Bob's provider names", () => {
    const bob = "a".repeat(64);
    const server = "b".repeat(64);
    const summary = summarizeClientPools(
      [
        { name: "shared", clients: [bob, server], fallback: "any", providers: { xai: [A] } },
        { name: "late", clients: [bob], fallback: "deny", providers: { claude: [B] } },
        { name: "other", clients: ["c".repeat(64)], fallback: "deny", providers: { claude: [A] } },
        { name: "rest", clients: ["*"], fallback: "any", providers: {} },
      ],
      { bob: [bob], server: [server] },
    );
    expect(summary).toEqual([
      { caller: "bob", fallback: "any", providers: { grok: [A] } },
      { caller: "everyone", fallback: "any", providers: {} },
    ]);
  });
});
