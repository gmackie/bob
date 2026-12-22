import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { ConnectionState, HostSnapshotWire } from "@bob/ws";

import { createSharedGatewayStore, sharedGatewayKey, visibleProxyResult } from "./shared-gateway-store";
import type { SharedGatewayStore } from "./shared-gateway-store";
import { useWorkspaceGateway } from "./use-gateway";
import type { GatewaySession } from "./use-gateway";

/**
 * The host-level part of the gateway, shared: one socket per workspace for
 * every mounted screen that asks for it, however deep the stack. See
 * shared-gateway-store.ts for why.
 */
export interface SharedGateway {
  connectionState: ConnectionState;
  /** The workspace host's latest heartbeat; a pushed screen gets the one already received. */
  hostSnapshot: HostSnapshotWire | null;
  sessions: GatewaySession[];
  /** The proxy's answer to a proxy action, if one arrived after this screen opened. */
  lastProxyResult: { ok: boolean; detail?: string } | null;
  /** Re-subscribe the shared socket for a fresh workspace and host snapshot. */
  refresh: () => void;
}

const SharedGatewayContext = createContext<SharedGatewayStore | null>(null);

/** Holds the shared sockets. Mounted once, in the root layout. */
export function SharedGatewayProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createSharedGatewayStore);
  const workspaces = useSyncExternalStore(store.subscribe, store.workspaces);
  return (
    <SharedGatewayContext.Provider value={store}>
      {workspaces.map((key) => (
        <SharedGatewayConnection key={`workspace:${key}`} store={store} workspaceKey={key} />
      ))}
      {children}
    </SharedGatewayContext.Provider>
  );
}

/** One workspace's socket, open while any screen uses it. Renders nothing. */
function SharedGatewayConnection({ store, workspaceKey }: { store: SharedGatewayStore; workspaceKey: string }) {
  const { connectionState, hostSnapshot, sessions, lastProxyResult, refresh } = useWorkspaceGateway(workspaceKey || null);
  useEffect(() => {
    store.publish(workspaceKey, { connectionState, hostSnapshot, sessions, lastProxyResult, refresh });
  }, [store, workspaceKey, connectionState, hostSnapshot, sessions, lastProxyResult, refresh]);
  useEffect(() => () => store.drop(workspaceKey), [store, workspaceKey]);
  return null;
}

function useSharedGatewayStore(): SharedGatewayStore {
  const store = useContext(SharedGatewayContext);
  if (!store) throw new Error("useSharedGateway needs SharedGatewayProvider above it (src/app/_layout.tsx).");
  return store;
}

/**
 * The shared gateway for `workspaceId` (the screen's selected workspace).
 * Keeps that workspace's socket open while the calling screen is mounted.
 */
export function useSharedGateway(workspaceId: string | null): SharedGateway {
  const store = useSharedGatewayStore();
  const key = sharedGatewayKey(workspaceId);
  useEffect(() => store.acquire(key), [store, key]);
  const state = useSyncExternalStore(store.subscribe, () => store.get(key));
  // Answers that came before this screen opened belong to whichever screen
  // asked; a screen with its own socket never saw them either.
  const [seenSeq] = useState(store.proxySeq);
  return {
    connectionState: state.connectionState,
    hostSnapshot: state.hostSnapshot,
    sessions: state.sessions,
    lastProxyResult: visibleProxyResult(state.proxyResult, seenSeq),
    refresh: state.refresh,
  };
}
