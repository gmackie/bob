"use client";

/**
 * The proxy host the provider pages read from.
 *
 * - useProxyHost: the workspace whose runner reports the proxy's accounts, its
 *   latest heartbeat (from the cache the dashboard socket keeps warm), and
 *   whether the viewer owns it.
 * - useClock, useRangeParam: the page clock and the ?range= parameter.
 * - useBudgetPolicy: the governor's read model, for its view of an account.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";

import type { BudgetPolicy, BudgetStateWire, BudgetVerdict, HostSnapshotWire } from "@bob/ws";

import { useBobQueryClient } from "~/rpc/react";

import { parseRange, pickProxyHost, type AccountRange, type HostMembership, type ProxyHostChoice } from "./accounts-model";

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

export interface BudgetStateResponse {
  state: BudgetStateWire;
  verdict: BudgetVerdict;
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
