"use client";

/**
 * The proxy host the provider pages act through, and the hooks that act.
 *
 * - useProxyHost: the workspace whose runner reports the proxy's accounts, its
 *   latest heartbeat (from the cache the dashboard socket keeps warm), and
 *   whether the viewer owns it. Controls render only for owners; the RPCs
 *   refuse everyone else anyway.
 * - useProxyControls: the per-account buttons (proxyControl.set, answered on
 *   the workspace socket) and proxy management (proxyControl.manage, answered
 *   in the response). Opening its own socket also keeps that workspace's
 *   heartbeat arriving when the shell is subscribed to another one.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";

import type { BudgetPolicy, BudgetStateWire, BudgetVerdict, HostSnapshotWire, ProxyControlAction, ProxyManageAction, ProxyManageData, ProxyManageParams } from "@bob/ws";

import { useSessionSocket } from "~/hooks/use-session-socket";
import { useBobQueryClient } from "~/rpc/react";

import { parseRange, pickProxyHost, type AccountRange, type HostMembership, type ProxyHostChoice } from "./accounts-model";
import type { BudgetPolicyChangeWire } from "./audit-model";

/** Ticks every 30s so countdowns stay current. */
export function useClock(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** The range lives in the URL (?range=7d), so a shared link keeps it. */
export function useRangeParam(): [AccountRange, (range: AccountRange) => void] {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const range = parseRange(searchParams?.get("range"));
  const set = useCallback(
    (next: AccountRange) => {
      const params = new URLSearchParams(searchParams?.toString() ?? "");
      if (next === "24h") params.delete("range");
      else params.set("range", next);
      const query = params.toString();
      router.replace(`${pathname}${query ? `?${query}` : ""}`, { scroll: false });
    },
    [pathname, router, searchParams],
  );
  return [range, set];
}

export function useProxyHost(): ProxyHostChoice & { loading: boolean } {
  const bobQuery = useBobQueryClient();
  const searchParams = useSearchParams();
  const { data, isLoading } = useQuery(bobQuery("projects.workspace.list").queryOptions(undefined, { staleTime: 60_000 }));
  const memberships = useMemo(() => (Array.isArray(data) ? (data as unknown as HostMembership[]) : []), [data]);
  const ids = memberships.flatMap((m) => (m.workspace ? [m.workspace.id] : []));
  const snapshots = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["hostSnapshot", id],
      queryFn: () => null as HostSnapshotWire | null,
      enabled: false,
      staleTime: Number.POSITIVE_INFINITY,
    })),
  });
  const byId: Record<string, HostSnapshotWire | null | undefined> = {};
  ids.forEach((id, i) => {
    byId[id] = snapshots[i]?.data as HostSnapshotWire | null | undefined;
  });
  const choice = pickProxyHost(memberships, byId, searchParams?.get("workspace") ?? null);
  return { ...choice, loading: isLoading };
}

export interface ManageAnswer {
  ok: boolean;
  detail?: string;
  conflict?: boolean;
  etag?: string;
  data?: ProxyManageData;
}

export interface ProxyControls {
  /** The viewer's user id once the socket says it; "you" in the audit trail. */
  viewerId: string | null;
  /** One of the account buttons; its answer arrives as `lastResult`. */
  act: (action: ProxyControlAction, accountId?: string) => void;
  pending: { action: ProxyControlAction; accountId?: string } | null;
  lastResult: { ok: boolean; detail?: string; action: ProxyControlAction } | null;
  /** A management call, answered in place. Never throws: failures come back as ok false. */
  manage: (action: ProxyManageAction, options?: { accountId?: string; params?: ProxyManageParams }) => Promise<ManageAnswer>;
}

export function useProxyControls(workspaceId: string | null): ProxyControls {
  const bobQuery = useBobQueryClient();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<ProxyControls["pending"]>(null);
  // The control this page is waiting on. A ref, so a result that lands before
  // the next render still finds it; results for other people's actions (the
  // gateway sends every owner socket each result) are ignored.
  const requestIdRef = useRef<string | null>(null);
  // The action that request was for, for the same reason.
  const pendingActionRef = useRef<ProxyControlAction | null>(null);
  const [lastResult, setLastResult] = useState<ProxyControls["lastResult"]>(null);

  const { data: gateway } = useQuery(bobQuery("agent.session.getGatewayWebSocketUrl").queryOptions(undefined, { enabled: Boolean(workspaceId) }));
  const { connectionState, subscribeWorkspace, userId } = useSessionSocket({
    gatewayUrl: gateway?.url ?? "",
    token: gateway?.token ?? "",
    enabled: Boolean(workspaceId && gateway?.url && gateway?.token),
    onHostSnapshot: (snapshotWorkspaceId, snapshot) => queryClient.setQueryData(["hostSnapshot", snapshotWorkspaceId], snapshot),
    onProxyControlResult: (message) => {
      if (!requestIdRef.current || message.requestId !== requestIdRef.current) return;
      requestIdRef.current = null;
      const action = pendingActionRef.current ?? "test";
      pendingActionRef.current = null;
      setLastResult({ ok: message.ok, ...(message.detail ? { detail: message.detail } : {}), action });
      setPending(null);
      void queryClient.invalidateQueries({ queryKey: ["rpc", "accounts.list"] });
      void queryClient.invalidateQueries({ queryKey: ["rpc", "accounts.detail"] });
      void queryClient.invalidateQueries({ queryKey: ["rpc", "accounts.events"] });
    },
  });
  useEffect(() => {
    if (connectionState.status !== "connected" || !workspaceId) return;
    subscribeWorkspace(undefined, workspaceId);
  }, [connectionState.status, workspaceId, subscribeWorkspace]);

  const setMutation = useMutation(bobQuery("proxyControl.set").mutationOptions({}));
  const act = useCallback(
    (action: ProxyControlAction, accountId?: string) => {
      if (!workspaceId) return;
      const id = crypto.randomUUID();
      requestIdRef.current = id;
      pendingActionRef.current = action;
      setPending({ action, ...(accountId ? { accountId } : {}) });
      setLastResult(null);
      setMutation.mutate(
        { workspaceId, requestId: id, action, ...(accountId ? { accountId } : {}) },
        {
          onError: (error) => {
            setPending(null);
            requestIdRef.current = null;
            pendingActionRef.current = null;
            setLastResult({ ok: false, detail: error.message, action });
          },
        },
      );
    },
    [workspaceId, setMutation],
  );

  const manage = useCallback(
    async (action: ProxyManageAction, options: { accountId?: string; params?: ProxyManageParams } = {}): Promise<ManageAnswer> => {
      if (!workspaceId) return { ok: false, detail: "No host reports the proxy yet." };
      try {
        const answer = await bobQuery("proxyControl.manage").call({
          workspaceId,
          requestId: crypto.randomUUID(),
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
    [bobQuery, workspaceId],
  );

  return { viewerId: userId, act, pending, lastResult, manage };
}

/** A read through proxyControl.manage as a query: cached, refetched on demand, owner-only. */
export function useManageQuery<T extends ProxyManageData["kind"]>(
  controls: ProxyControls,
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
    // A refetch replaces the document a draft (the pools grid) is built on;
    // only an explicit reload, a save or a 412 should do that.
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const answer = await controls.manage(action, { ...(options.accountId ? { accountId: options.accountId } : {}), ...(options.params ? { params: options.params } : {}) });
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

/** The governor's read model and policy (owner-only), and how to save the policy. */
export function useBudgetPolicy() {
  const bobQuery = useBobQueryClient();
  const queryClient = useQueryClient();
  const query = useQuery(bobQuery("budget.state").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const data = query.data as unknown as BudgetStateResponse | undefined;
  const { mutateAsync } = useMutation(bobQuery("budget.setPolicy").mutationOptions({}));
  const savePolicy = useCallback(
    async (policy: BudgetPolicy, note: string) => {
      await mutateAsync({ policy: policy as unknown as Record<string, unknown>, note: note.slice(0, 500) });
      await queryClient.invalidateQueries({ queryKey: ["rpc", "budget.state"] });
    },
    [mutateAsync, queryClient],
  );
  return { data, policy: data?.state.policy, savePolicy, loading: query.isLoading };
}
