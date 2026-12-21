"use client";

/**
 * The provider page's accounts (2026-12-20 plan, Phase 3): the range picker,
 * one card per account, the reset timeline for the next seven days and the
 * weekly-use comparison. Owner-only data: for anyone else the accounts RPCs
 * refuse, and this section says so instead of showing empty cards.
 */

import { useMemo } from "react";
import Link from "next/link";
import { useQueries, useQuery } from "@tanstack/react-query";

import { Card } from "@gmacko/core/ui/card";

import { useBobQueryClient } from "~/rpc/react";

import { AccountGrid, RangePicker } from "./account-card";
import {
  dedupeAccounts,
  RANGE_LABELS,
  rangeBucket,
  weeklyMeter,
  accountName,
  type AccountDetailWire,
  type AccountsListWire,
  type AccountUsageListWire,
} from "./accounts-model";
import { allowedCallers, buildPoolGrid, type PoolGrid } from "./pools-model";
import { ResetTimelineView, WeeklyComparisonView } from "./provider-charts";
import { buildAccountCards, buildResetTimeline, buildWeeklyComparison, providerHeadline } from "./provider-model";
import { useClock, useManageQuery, useProxyControls, useProxyHost, useRangeParam } from "./use-proxy-host";

export function ProviderAccountsSection({ provider }: { provider: string }) {
  const bobQuery = useBobQueryClient();
  const now = useClock();
  const [range, setRange] = useRangeParam();
  const host = useProxyHost();
  const controls = useProxyControls(host.isOwner ? host.workspaceId : null);

  const listQuery = useQuery(bobQuery("accounts.list").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const list = listQuery.data as unknown as AccountsListWire | undefined;
  const accounts = useMemo(() => dedupeAccounts(list?.accounts ?? []).filter((a) => a.provider === provider), [list, provider]);
  const indexes = accounts.map((a) => a.authIndex).filter((idx): idx is string => Boolean(idx));

  const usageQueries = useQueries({
    queries: indexes.map((authIndex) => bobQuery("accounts.usage").queryOptions({ range, by: rangeBucket(range), authIndex }, { staleTime: 60_000, retry: false })),
  });
  const detailQueries = useQueries({
    queries: indexes.map((authIndex) => bobQuery("accounts.detail").queryOptions({ authIndex, range }, { staleTime: 60_000, retry: false })),
  });
  const usage = Object.fromEntries(indexes.map((idx, i) => [idx, (usageQueries[i]?.data as unknown as AccountUsageListWire | undefined)?.rows]));
  const details = Object.fromEntries(indexes.map((idx, i) => [idx, detailQueries[i]?.data as unknown as AccountDetailWire | undefined]));

  const canManage = host.isOwner && Boolean(host.snapshot?.proxy?.accounts);
  const poolsQuery = useManageQuery(controls, [host.workspaceId], "client_pools_get", "client_pools", { enabled: canManage });
  const routingQuery = useManageQuery(controls, [host.workspaceId], "routing_get", "routing", { enabled: canManage });
  const grid: PoolGrid | undefined = useMemo(
    () => (poolsQuery.data ? buildPoolGrid(poolsQuery.data.data, host.snapshot?.proxy?.callers) : undefined),
    [poolsQuery.data, host.snapshot],
  );

  const cards = buildAccountCards(accounts, provider, {
    snapshot: host.snapshot,
    usage,
    allowed: (authIndex) => (grid && authIndex ? allowedCallers(grid, { authIndex, provider }) : undefined),
    range,
    now,
  });
  const timeline = buildResetTimeline(accounts, provider, now);
  const compare = buildWeeklyComparison(accounts, provider, details, now);
  const routing = routingQuery.data?.data;
  const headline = providerHeadline(provider, cards, host.snapshot, routing ? { strategy: routing.strategy, sessionAffinity: routing.sessionAffinity } : undefined);

  if (listQuery.isError) {
    return (
      <Card className="p-5 text-sm text-muted-foreground" data-testid="provider-accounts-forbidden">
        Provider accounts are visible to workspace owners only.
      </Card>
    );
  }

  return (
    <section aria-labelledby="provider-accounts-title" className="flex flex-col gap-4" data-testid="provider-accounts">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="provider-accounts-title" className="font-display text-base font-semibold">
            Accounts on the proxy
          </h2>
          <p className="text-xs text-muted-foreground">{listQuery.isLoading ? "Loading…" : headline}</p>
        </div>
        <div className="flex items-center gap-3">
          <RangePicker value={range} onChange={setRange} />
          {host.isOwner ? (
            <Link href="/providers#pools" className="text-xs text-primary hover:underline">
              Edit pools →
            </Link>
          ) : null}
        </div>
      </div>

      <AccountGrid cards={cards} empty={listQuery.isLoading ? "Loading accounts…" : "No account for this provider has reported through the proxy."} />

      {accounts.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card className="p-4">
            <h3 className="mb-2 font-display text-sm font-semibold">Resets in the next 7 days</h3>
            <ResetTimelineView timeline={timeline} />
          </Card>
          <Card className="p-4">
            <h3 className="mb-2 font-display text-sm font-semibold">Weekly use, account by account</h3>
            <WeeklyComparisonView rows={compare} rangeLabel={`last ${RANGE_LABELS[range]}`} />
          </Card>
        </div>
      ) : null}
      {accounts.some((a) => !weeklyMeter(a.meters)) ? (
        <p className="text-[11px] text-muted-foreground">
          {accounts
            .filter((a) => !weeklyMeter(a.meters))
            .map((a) => accountName(a.label, a.authIndex))
            .join(", ")}{" "}
          report no weekly meter yet; the proxy host's poller fills it within five minutes once it covers this provider.
        </p>
      ) : null}
    </section>
  );
}
