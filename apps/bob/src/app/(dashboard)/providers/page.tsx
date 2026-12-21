"use client";

/**
 * /providers: every provider the inference proxy holds accounts for
 * (2026-12-20 plan, Phases 3 and 4). One row per provider, then for owners
 * the pools editor (which accounts each caller may use), proxy-wide routing,
 * and the audit trail of every change with its revert.
 */

import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import type { ProxyClientPoolsWire } from "@bob/ws";

import { accountNamer, dedupeAccounts, type AccountEventWire, type AccountsListWire } from "~/components/accounts/accounts-model";
import { buildAuditTrail } from "~/components/accounts/audit-model";
import { AuditTrail, makeReverter } from "~/components/accounts/audit-trail";
import { PoolsEditor } from "~/components/accounts/pools-editor";
import { poolAccountsFrom } from "~/components/accounts/pools-model";
import { buildProvidersIndex } from "~/components/accounts/provider-model";
import { ProvidersTable } from "~/components/accounts/providers-table";
import { ProxyRoutingCard } from "~/components/accounts/proxy-routing-card";
import { useBudgetPolicy, useClock, useManageQuery, useProxyControls, useProxyHost } from "~/components/accounts/use-proxy-host";
import { Breadcrumbs } from "~/components/layout/breadcrumbs";
import { useBobQueryClient } from "~/rpc/react";

export default function ProvidersPage() {
  const bobQuery = useBobQueryClient();
  const queryClient = useQueryClient();
  const now = useClock();
  const host = useProxyHost();
  const controls = useProxyControls(host.isOwner ? host.workspaceId : null);
  const budget = useBudgetPolicy();

  const listQuery = useQuery(bobQuery("accounts.list").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const accounts = useMemo(() => dedupeAccounts((listQuery.data as unknown as AccountsListWire | undefined)?.accounts ?? []), [listQuery.data]);
  const eventsQuery = useQuery(bobQuery("accounts.events").queryOptions({ limit: 100 }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const events = ((eventsQuery.data as unknown as { events?: AccountEventWire[] } | undefined)?.events ?? []) as AccountEventWire[];

  const canManage = host.isOwner && Boolean(host.snapshot?.proxy?.accounts);
  const poolsQuery = useManageQuery(controls, [host.workspaceId], "client_pools_get", "client_pools", { enabled: canManage });
  const routingQuery = useManageQuery(controls, [host.workspaceId], "routing_get", "routing", { enabled: canManage });

  const rows = buildProvidersIndex(accounts, host.snapshot, now);
  const poolAccounts = useMemo(() => poolAccountsFrom(accounts), [accounts]);
  const audit = buildAuditTrail({
    events,
    policyChanges: budget.data?.policyChanges ?? [],
    accountName: accountNamer(accounts),
    viewerId: controls.viewerId,
    now,
  });
  const revert = makeReverter(controls, budget.policy, budget.savePolicy);

  const setPoolsDoc = (doc: ProxyClientPoolsWire, etag: string | null) =>
    queryClient.setQueryData(["proxyManage", "client_pools_get", host.workspaceId], { data: { kind: "client_pools", ...doc }, etag });

  return (
    <main className="mx-auto flex max-w-[1200px] flex-col gap-6 px-4 py-8 sm:px-6">
      <Breadcrumbs items={[{ label: "Providers" }]} />
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-semibold">Providers</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Every subscription account the inference proxy holds: how full it is, who is using it, and which callers may.
          </p>
        </div>
        {host.workspaceName ? <span className="text-xs text-muted-foreground">via {host.workspaceName}</span> : null}
      </header>

      {listQuery.isError ? (
        <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/8 p-4 text-sm text-destructive">
          Could not load provider accounts: {(listQuery.error as Error)?.message ?? "unknown error"}. Only workspace owners can open this page.
        </div>
      ) : (
        <ProvidersTable rows={rows} loading={listQuery.isLoading} />
      )}

      {host.isOwner ? (
        canManage ? (
          <>
            {poolsQuery.data ? (
              <PoolsEditor
                doc={poolsQuery.data.data}
                etag={poolsQuery.data.etag}
                snapshot={host.snapshot}
                accounts={poolAccounts}
                controls={controls}
                {...(budget.policy ? { policy: budget.policy, savePolicy: budget.savePolicy } : {})}
                onDocument={setPoolsDoc}
              />
            ) : (
              <p className="rounded-xl border border-border p-4 text-sm text-muted-foreground">
                {poolsQuery.isError ? `Client pools are not available: ${(poolsQuery.error as Error).message}. The proxy needs the client-pools patch.` : "Reading the proxy's client pools…"}
              </p>
            )}
            {routingQuery.data ? (
              <ProxyRoutingCard routing={routingQuery.data.data} etag={routingQuery.data.etag} controls={controls} canEdit={canManage} onReload={() => void routingQuery.refetch()} />
            ) : routingQuery.isError ? (
              <p className="rounded-xl border border-border p-4 text-sm text-muted-foreground">Routing settings are not available: {(routingQuery.error as Error).message}</p>
            ) : null}
          </>
        ) : (
          <p className="rounded-xl border border-border p-4 text-sm text-muted-foreground">
            {host.snapshot ? "This host reports no proxy accounts, so pools and routing cannot be changed from here." : "Waiting for the runner's heartbeat before pools and routing can be changed."}
          </p>
        )
      ) : null}

      <AuditTrail entries={audit} revert={revert} canRevert={host.isOwner} />
    </main>
  );
}
