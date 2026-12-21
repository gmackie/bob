"use client";

/**
 * /providers: every provider the inference proxy holds accounts for
 * (2026-12-20 plan, Phase 3). One row per provider: account states, capacity
 * left, the next reset, what is in flight and who is using it.
 */

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { dedupeAccounts, type AccountsListWire } from "~/components/accounts/accounts-model";
import { buildProvidersIndex } from "~/components/accounts/provider-model";
import { ProvidersTable } from "~/components/accounts/providers-table";
import { useClock, useProxyHost } from "~/components/accounts/use-proxy-host";
import { Breadcrumbs } from "~/components/layout/breadcrumbs";
import { useBobQueryClient } from "~/rpc/react";

export default function ProvidersPage() {
  const bobQuery = useBobQueryClient();
  const now = useClock();
  const host = useProxyHost();

  const listQuery = useQuery(bobQuery("accounts.list").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const accounts = useMemo(() => dedupeAccounts((listQuery.data as unknown as AccountsListWire | undefined)?.accounts ?? []), [listQuery.data]);
  const rows = buildProvidersIndex(accounts, host.snapshot, now);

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
    </main>
  );
}
