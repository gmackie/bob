import type { ConnectionState, HostSnapshotWire } from "@bob/ws";

import type { GatewaySession } from "./use-gateway";

/**
 * One gateway socket per workspace, shared by every screen that only needs
 * the workspace's host-level state (the provider screens and Nodes).
 *
 * useGateway opens a socket per call, so Providers → provider → account kept
 * three sockets open, and each pushed screen started with no host snapshot
 * until the next heartbeat (~30 s) reached its own socket. Here screens
 * acquire the workspace they show; the first acquire asks for a connection,
 * later ones reuse it and read its latest state at once, and the connection
 * goes away only when the last screen releases it.
 *
 * The store owns no socket. SharedGatewayProvider renders one connection per
 * workspace in `workspaces()`, and that connection publishes its state here.
 * It is keyed by workspace so a snapshot from one workspace is never shown on
 * a screen for another, which would put one host's accounts under another
 * workspace's owner controls.
 */

/** A proxy answer, numbered so each screen shows only answers that arrived after it opened. */
export interface SequencedProxyResult {
  seq: number;
  answer: { ok: boolean; detail?: string };
}

/** What a connection publishes: the host-level part of UseGatewayResult. */
export interface PublishedGatewayState {
  connectionState: ConnectionState;
  hostSnapshot: HostSnapshotWire | null;
  sessions: GatewaySession[];
  lastProxyResult: { ok: boolean; detail?: string } | null;
  refresh: () => void;
}

export interface SharedGatewayState {
  connectionState: ConnectionState;
  hostSnapshot: HostSnapshotWire | null;
  sessions: GatewaySession[];
  proxyResult: SequencedProxyResult | null;
  refresh: () => void;
}

/** Workspace key for the store: "" is "no workspace selected yet", as useGateway subscribes then. */
export function sharedGatewayKey(workspaceId: string | null | undefined): string {
  return workspaceId ?? "";
}

export const EMPTY_SHARED_GATEWAY_STATE: SharedGatewayState = Object.freeze({
  connectionState: "disconnected",
  hostSnapshot: null,
  sessions: [],
  proxyResult: null,
  refresh: () => {},
});

export interface SharedGatewayStore {
  /** A screen starts using the workspace's connection. Returns its release; calling that twice is harmless. */
  acquire: (key: string) => () => void;
  /** Workspaces at least one screen is using: the connections to keep open. Same array until the set changes. */
  workspaces: () => readonly string[];
  /** The workspace's latest state, or EMPTY_SHARED_GATEWAY_STATE before its connection reports. Same object until it changes. */
  get: (key: string) => SharedGatewayState;
  /** A connection reports its current state. */
  publish: (key: string, next: PublishedGatewayState) => void;
  /** A connection closed: forget its state so the next one starts clean. */
  drop: (key: string) => void;
  /** The highest proxy answer number handed out so far, across workspaces. */
  proxySeq: () => number;
  subscribe: (listener: () => void) => () => void;
}

export function createSharedGatewayStore(): SharedGatewayStore {
  const users = new Map<string, number>();
  const states = new Map<string, SharedGatewayState>();
  /** The answer object each state's proxyResult was numbered from, to number each answer once. */
  const answers = new Map<string, PublishedGatewayState["lastProxyResult"]>();
  const listeners = new Set<() => void>();
  let wanted: readonly string[] = [];
  let seq = 0;

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const recomputeWanted = () => {
    const next = [...users.keys()];
    if (next.length === wanted.length && next.every((key, index) => key === wanted[index])) return false;
    wanted = next;
    return true;
  };

  return {
    acquire(key) {
      users.set(key, (users.get(key) ?? 0) + 1);
      if (recomputeWanted()) notify();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const count = (users.get(key) ?? 0) - 1;
        if (count > 0) {
          users.set(key, count);
          return;
        }
        users.delete(key);
        // The state stays until the connection unmounts (drop): a screen that
        // re-acquires in the same tick (a replace, StrictMode) keeps the live
        // connection and its snapshot.
        if (recomputeWanted()) notify();
      };
    },
    workspaces: () => wanted,
    get: (key) => states.get(key) ?? EMPTY_SHARED_GATEWAY_STATE,
    publish(key, next) {
      const previous = states.get(key);
      let proxyResult = previous?.proxyResult ?? null;
      if (next.lastProxyResult && next.lastProxyResult !== answers.get(key)) {
        seq += 1;
        proxyResult = { seq, answer: next.lastProxyResult };
      }
      answers.set(key, next.lastProxyResult);
      if (
        previous &&
        previous.connectionState === next.connectionState &&
        previous.hostSnapshot === next.hostSnapshot &&
        previous.sessions === next.sessions &&
        previous.refresh === next.refresh &&
        previous.proxyResult === proxyResult
      ) {
        return;
      }
      states.set(key, {
        connectionState: next.connectionState,
        hostSnapshot: next.hostSnapshot,
        sessions: next.sessions,
        proxyResult,
        refresh: next.refresh,
      });
      notify();
    },
    drop(key) {
      answers.delete(key);
      if (states.delete(key)) notify();
    },
    proxySeq: () => seq,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The proxy answer a screen shows: only one that arrived after `seenSeq`, when the screen opened. */
export function visibleProxyResult(
  result: SequencedProxyResult | null,
  seenSeq: number,
): SequencedProxyResult["answer"] | null {
  return result && result.seq > seenSeq ? result.answer : null;
}
