import { describe, expect, it, vi } from "vitest";
import type { HostSnapshotWire } from "@bob/ws";

import {
  EMPTY_SHARED_GATEWAY_STATE,
  createSharedGatewayStore,
  sharedGatewayKey,
  visibleProxyResult,
} from "./shared-gateway-store";
import type { PublishedGatewayState } from "./shared-gateway-store";

const snapshot = (hostId: string): HostSnapshotWire => ({
  schemaVersion: 1,
  hostId,
  daemonVersion: "test",
  queueDepth: 0,
  checkedAt: "2026-12-21T00:00:00.000Z",
  providers: [],
});
const refresh = () => {};

function published(overrides: Partial<PublishedGatewayState> = {}): PublishedGatewayState {
  return { connectionState: "connected", hostSnapshot: null, sessions: [], lastProxyResult: null, refresh, ...overrides };
}

describe("shared gateway store", () => {
  it("gives a second screen the snapshot the first already received", () => {
    const store = createSharedGatewayStore();
    store.acquire("w1"); // Providers index
    const heartbeat = snapshot("host-a");
    store.publish("w1", published({ hostSnapshot: heartbeat }));

    store.acquire("w1"); // pushed provider screen, first render
    expect(store.get("w1").hostSnapshot).toBe(heartbeat);
    expect(store.get("w1").connectionState).toBe("connected");
  });

  it("asks for one connection however many screens use the workspace", () => {
    const store = createSharedGatewayStore();
    store.acquire("w1");
    store.acquire("w1");
    store.acquire("w1");
    expect(store.workspaces()).toEqual(["w1"]);
  });

  it("keeps the connection until the last screen releases it", () => {
    const store = createSharedGatewayStore();
    const releaseIndex = store.acquire("w1");
    const releaseProvider = store.acquire("w1");
    const releaseAccount = store.acquire("w1");
    store.publish("w1", published({ hostSnapshot: snapshot("host-a") }));

    releaseAccount(); // back from the account screen
    releaseProvider();
    expect(store.workspaces()).toEqual(["w1"]);
    expect(store.get("w1").hostSnapshot).not.toBeNull();

    releaseIndex();
    expect(store.workspaces()).toEqual([]);
  });

  it("counts a release once, so a repeated cleanup cannot close another screen's connection", () => {
    const store = createSharedGatewayStore();
    const releaseA = store.acquire("w1");
    store.acquire("w1");
    releaseA();
    releaseA();
    expect(store.workspaces()).toEqual(["w1"]);
  });

  it("keeps the state through a release and re-acquire until the connection drops", () => {
    const store = createSharedGatewayStore();
    const release = store.acquire("w1");
    const heartbeat = snapshot("host-a");
    store.publish("w1", published({ hostSnapshot: heartbeat }));

    release();
    store.acquire("w1"); // router.replace: the next screen mounts in the same commit
    expect(store.get("w1").hostSnapshot).toBe(heartbeat);

    store.drop("w1"); // the connection did close
    expect(store.get("w1")).toBe(EMPTY_SHARED_GATEWAY_STATE);
  });

  it("never shows one workspace's host on a screen for another", () => {
    const store = createSharedGatewayStore();
    store.acquire("w1");
    store.acquire("w2");
    store.publish("w1", published({ hostSnapshot: snapshot("host-a") }));

    expect(store.workspaces()).toEqual(["w1", "w2"]);
    expect(store.get("w2").hostSnapshot).toBeNull();
  });

  it("starts empty and disconnected before the connection reports", () => {
    const store = createSharedGatewayStore();
    store.acquire("w1");
    expect(store.get("w1")).toBe(EMPTY_SHARED_GATEWAY_STATE);
    expect(store.get("w1").connectionState).toBe("disconnected");
  });

  it("returns the same state object until something changes, and notifies only on change", () => {
    const store = createSharedGatewayStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.acquire("w1");
    expect(listener).toHaveBeenCalledTimes(1); // the connection set changed

    const heartbeat = snapshot("host-a");
    const sessions: PublishedGatewayState["sessions"] = [];
    store.publish("w1", published({ hostSnapshot: heartbeat, sessions }));
    const first = store.get("w1");
    expect(listener).toHaveBeenCalledTimes(2);

    store.publish("w1", published({ hostSnapshot: heartbeat, sessions }));
    expect(store.get("w1")).toBe(first);
    expect(listener).toHaveBeenCalledTimes(2);

    store.acquire("w1"); // a second screen: same connection set
    expect(store.workspaces()).toEqual(["w1"]);
    expect(listener).toHaveBeenCalledTimes(2);

    store.publish("w1", published({ hostSnapshot: snapshot("host-a"), sessions }));
    expect(store.get("w1")).not.toBe(first);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("returns the same workspace list until the set changes", () => {
    const store = createSharedGatewayStore();
    store.acquire("w1");
    const list = store.workspaces();
    store.acquire("w1");
    expect(store.workspaces()).toBe(list);
  });

  it("numbers each proxy answer once, so a screen sees only answers after it opened", () => {
    const store = createSharedGatewayStore();
    store.acquire("w1");
    const before = { ok: false, detail: "refused" };
    store.publish("w1", published({ lastProxyResult: before }));
    const nodesSaw = store.get("w1").proxyResult;
    expect(visibleProxyResult(nodesSaw, 0)).toBe(before);

    // The account screen opens now; the Nodes answer is not its own.
    const accountSeen = store.proxySeq();
    expect(visibleProxyResult(store.get("w1").proxyResult, accountSeen)).toBeNull();

    // A heartbeat re-publishes the same answer: still not new.
    store.publish("w1", published({ lastProxyResult: before, hostSnapshot: snapshot("host-a") }));
    expect(store.get("w1").proxyResult?.seq).toBe(nodesSaw?.seq);
    expect(visibleProxyResult(store.get("w1").proxyResult, accountSeen)).toBeNull();

    const after = { ok: true };
    store.publish("w1", published({ lastProxyResult: after, hostSnapshot: snapshot("host-a") }));
    expect(visibleProxyResult(store.get("w1").proxyResult, accountSeen)).toEqual({ ok: true });
  });

  it("keys no selected workspace apart from any real one", () => {
    expect(sharedGatewayKey(null)).toBe("");
    expect(sharedGatewayKey(undefined)).toBe("");
    expect(sharedGatewayKey("w1")).toBe("w1");
  });
});
