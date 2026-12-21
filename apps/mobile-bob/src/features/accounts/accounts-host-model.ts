import type { HostSnapshotWire } from "@bob/ws";
import type { HostMembership } from "@bob/ws/accounts";

/**
 * Which proxy host the phone's provider screens act through, and whether the
 * viewer may act at all.
 *
 * The web picks among every workspace it holds a heartbeat for
 * (pickProxyHost). The phone holds one heartbeat, the selected workspace's
 * (useSharedGateway subscribes to that workspace only), so it acts through that
 * workspace or not at all. Controls are for its owners only, and need the
 * heartbeat to list proxy accounts; the RPCs refuse everyone else anyway.
 */
export interface PhoneProxyHost {
  workspaceId: string | null;
  isOwner: boolean;
  snapshot: HostSnapshotWire | null;
  /** Owner, and the heartbeat lists the proxy's accounts: controls render. */
  canManage: boolean;
  /** Why an owner sees no controls yet. */
  note?: string;
}

export function phoneProxyHost(
  memberships: readonly HostMembership[],
  selectedWorkspaceId: string | null,
  snapshot: HostSnapshotWire | null,
): PhoneProxyHost {
  const membership = selectedWorkspaceId ? memberships.find((m) => m.workspace?.id === selectedWorkspaceId) : undefined;
  const isOwner = membership?.role === "owner";
  const hasAccounts = Boolean(snapshot?.proxy?.accounts);
  const canManage = isOwner && hasAccounts;
  let note: string | undefined;
  if (isOwner && !hasAccounts) {
    note = snapshot
      ? "This workspace's host reports no proxy accounts, so nothing can be changed from here."
      : "Waiting for the host's heartbeat before anything can be changed.";
  }
  return {
    workspaceId: membership ? (selectedWorkspaceId ?? null) : null,
    isOwner,
    snapshot,
    canManage,
    ...(note ? { note } : {}),
  };
}
