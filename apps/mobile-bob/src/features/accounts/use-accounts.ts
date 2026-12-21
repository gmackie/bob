import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { BudgetPolicy, BudgetStateWire, BudgetVerdict, ProxyManageAction, ProxyManageData, ProxyManageParams } from "@bob/ws";
import type { BudgetPolicyChangeWire, HostMembership } from "@bob/ws/accounts";

import { proxyRequestId } from "~/features/nodes/use-proxy-actions";
import { useSelectedWorkspace } from "~/hooks/use-selected-workspace";
import { useSharedGateway } from "~/hooks/use-shared-gateway";
import type { SharedGateway } from "~/hooks/use-shared-gateway";
import { rpc } from "~/utils/api";

import { phoneProxyHost } from "./accounts-host-model";
import type { PhoneProxyHost } from "./accounts-host-model";
import type { Manage, ManageAnswer } from "./pool-save";

/**
 * The provider screens' data hooks: the proxy host the phone acts through,
 * proxy management (proxyControl.manage, answered in the response), reads
 * through it as cached queries, and the governor's policy. The same RPCs as
 * the web's use-proxy-host.ts.
 */

/** Ticks every 30s so countdowns stay current. */
/**
 * Pull-to-refresh that spins only for a pull: background refetches (every
 * minute) must not drop the iOS indicator in on their own.
 */
export function usePulledRefresh(run: () => Promise<unknown>): { refreshing: boolean; onRefresh: () => void } {
  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.resolve()
      .then(run)
      .finally(() => setRefreshing(false));
  }, [run]);
  return { refreshing, onRefresh };
}

export function useClock(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** Whether the viewer owns the selected workspace; no gateway socket. */
export function useIsWorkspaceOwner(): boolean {
  const { selectedWorkspaceId, memberships } = useSelectedWorkspace();
  // SAFETY: projects.workspace.list rows carry the viewer's role, which the
  // selection type leaves out; only role and workspace.id are read.
  const rows = memberships as unknown as HostMembership[];
  return Boolean(selectedWorkspaceId) && rows.find((m) => m.workspace?.id === selectedWorkspaceId)?.role === "owner";
}

/**
 * The proxy host and the gateway it reports through. The socket is shared
 * with every other provider screen on the stack (and Nodes), so a pushed
 * screen has the heartbeat the one below it already received.
 */
export function useAccountsHost(): PhoneProxyHost & { gateway: SharedGateway } {
  const { selectedWorkspaceId, memberships } = useSelectedWorkspace();
  const gateway = useSharedGateway(selectedWorkspaceId);
  // SAFETY: projects.workspace.list rows carry the viewer's role, which the
  // selection type leaves out; phoneProxyHost reads only role and workspace.id.
  const host = phoneProxyHost(memberships as unknown as HostMembership[], selectedWorkspaceId, gateway.hostSnapshot);
  return { ...host, gateway };
}

/** proxyControl.manage, answered in place. Never throws: failures come back as ok false. */
export function useProxyManage(workspaceId: string | null): Manage {
  return useCallback<Manage>(
    async (action: ProxyManageAction, options: { accountId?: string; params?: ProxyManageParams } = {}): Promise<ManageAnswer> => {
      if (!workspaceId) return { ok: false, detail: "Only the workspace's owners can change the proxy, once its host reports it." };
      try {
        const answer = await rpc("proxyControl.manage").call({
          workspaceId,
          requestId: proxyRequestId(),
          action,
          ...(options.accountId ? { accountId: options.accountId } : {}),
          ...(options.params ? { params: options.params as Record<string, unknown> } : {}),
        });
        return {
          ok: answer.ok,
          ...(answer.detail ? { detail: answer.detail } : {}),
          ...(answer.conflict ? { conflict: true } : {}),
          ...(answer.etag ? { etag: answer.etag } : {}),
          ...(answer.data ? { data: answer.data as unknown as ProxyManageData } : {}),
        };
      } catch (error) {
        return { ok: false, detail: error instanceof Error ? error.message : "request failed" };
      }
    },
    [workspaceId],
  );
}

/** A read through proxyControl.manage as a query: cached, refetched on demand, owner-only. */
export function useManageQuery<T extends ProxyManageData["kind"]>(
  manage: Manage,
  key: readonly unknown[],
  action: ProxyManageAction,
  kind: T,
  options: { enabled: boolean; accountId?: string; params?: ProxyManageParams; staleTime?: number },
) {
  return useQuery({
    queryKey: ["proxyManage", action, ...key],
    enabled: options.enabled,
    staleTime: options.staleTime ?? 60_000,
    retry: false,
    // A refetch replaces the document the switches are built on; only a
    // pull-to-refresh, a save or a 412 should do that.
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const answer = await manage(action, { ...(options.accountId ? { accountId: options.accountId } : {}), ...(options.params ? { params: options.params } : {}) });
      if (!answer.ok || answer.data?.kind !== kind) throw new Error(answer.detail ?? "the proxy did not answer");
      return { data: answer.data as Extract<ProxyManageData, { kind: T }>, etag: answer.etag ?? null };
    },
  });
}

export interface BudgetStateResponse {
  state: BudgetStateWire;
  verdict: BudgetVerdict;
  policyChanges?: BudgetPolicyChangeWire[];
}

/** The governor's read model and policy (owner-only; absent for anyone else), and how to save the policy. */
export function useBudgetPolicy() {
  const queryClient = useQueryClient();
  const query = useQuery(rpc("budget.state").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  // SAFETY: budget.state answers Record<string, unknown>; its shape is
  // BudgetStateWire and BudgetVerdict from @bob/ws (validated there).
  const data = query.data as unknown as BudgetStateResponse | undefined;
  const { mutateAsync } = useMutation(rpc("budget.setPolicy").mutationOptions({}));
  const savePolicy = useCallback(
    async (policy: BudgetPolicy, note: string) => {
      await mutateAsync({ policy: policy as unknown as Record<string, unknown>, note: `mobile: ${note}`.slice(0, 500) });
      await queryClient.invalidateQueries(rpc("budget.state").queryFilter());
    },
    [mutateAsync, queryClient],
  );
  return { data, policy: data?.state.policy, savePolicy, refetch: query.refetch };
}
