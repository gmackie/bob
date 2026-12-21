"use client";

/**
 * /providers/[provider]/accounts/[authIndex]: one provider account (2026-12-20
 * plan, Phases 3 and 4). Everything Bob knows about it over a range: quota
 * windows with history, usage by model and caller, tokens, failures and
 * latency, cooldowns and the token, what happened to it, the runs it served
 * and the models it serves, plus the governor's view. Owners also get every
 * control for it, each audited with a revert.
 */

import { use, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import type { ProxyClientPoolsWire, ProxyCreditObservationWire } from "@bob/ws";
import { governState, providerLabel } from "@bob/ws";

import { AccountActions, ResetCredits } from "~/components/accounts/account-actions";
import { RangePicker } from "~/components/accounts/account-card";
import {
  buildCooldowns,
  buildGovernorView,
  buildIdentity,
  buildModels,
  buildQuotaWindows,
  buildRuns,
  buildTokenLifecycle,
  buildUsage,
  governorAccountId,
} from "~/components/accounts/account-page-model";
import { CooldownsAndToken, EventTimeline, GovernorSummary, IdentityHeader, ModelsServed, QuotaWindows, RunsServed, Section, UsageSections } from "~/components/accounts/account-sections";
import {
  accountNamer,
  dedupeAccounts,
  liveAccount,
  RANGE_LABELS,
  type AccountDetailWire,
  type AccountEventWire,
  type AccountRunWire,
  type AccountsListWire,
  type QuotaPointWire,
} from "~/components/accounts/accounts-model";
import { buildAuditTrail } from "~/components/accounts/audit-model";
import { AuditTrail, makeReverter } from "~/components/accounts/audit-trail";
import { describeEvent } from "~/components/accounts/events-model";
import { GovernorCard } from "~/components/accounts/governor-card";
import { poolAccountsFrom } from "~/components/accounts/pools-model";
import { RoutingCard } from "~/components/accounts/routing-card";
import { useBudgetPolicy, useClock, useManageQuery, useProxyControls, useProxyHost, useRangeParam } from "~/components/accounts/use-proxy-host";
import { Breadcrumbs } from "~/components/layout/breadcrumbs";
import { useProxySignIn } from "~/components/nodes/use-proxy-sign-in";
import { useBobQueryClient } from "~/rpc/react";

const RANGE_MS = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, "90d": 90 * 86_400_000 } as const;

export default function AccountPage({ params }: { params: Promise<{ provider: string; authIndex: string }> }) {
  const { provider, authIndex: rawIndex } = use(params);
  const authIndex = decodeURIComponent(rawIndex);
  const bobQuery = useBobQueryClient();
  const queryClient = useQueryClient();
  const now = useClock();
  const [range, setRange] = useRangeParam();
  const host = useProxyHost();
  const controls = useProxyControls(host.isOwner ? host.workspaceId : null);
  const signIn = useProxySignIn(host.workspaceId ?? "");
  const budget = useBudgetPolicy();

  const detailQuery = useQuery(bobQuery("accounts.detail").queryOptions({ authIndex, range }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const detail = detailQuery.data as unknown as AccountDetailWire | undefined;
  // At least a week of readings, so the 24-hour range can still compare each
  // window with this time last week; the chart trims to the range on show.
  const historyRange = range === "24h" ? "7d" : range;
  const historyQuery = useQuery(bobQuery("accounts.quotaHistory").queryOptions({ authIndex, range: historyRange }, { staleTime: 120_000, retry: false }));
  const history = ((historyQuery.data as unknown as { points?: QuotaPointWire[] } | undefined)?.points ?? []) as QuotaPointWire[];
  const eventsQuery = useQuery(bobQuery("accounts.events").queryOptions({ authIndex, limit: 100 }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const events = ((eventsQuery.data as unknown as { events?: AccountEventWire[] } | undefined)?.events ?? []) as AccountEventWire[];
  const runsQuery = useQuery(bobQuery("accounts.topRuns").queryOptions({ authIndex, range, limit: 20 }, { staleTime: 120_000, retry: false }));
  const runs = ((runsQuery.data as unknown as { runs?: AccountRunWire[] } | undefined)?.runs ?? []) as AccountRunWire[];
  const listQuery = useQuery(bobQuery("accounts.list").queryOptions({}, { staleTime: 60_000, retry: false }));
  const allAccounts = useMemo(() => dedupeAccounts((listQuery.data as unknown as AccountsListWire | undefined)?.accounts ?? []), [listQuery.data]);

  const live = liveAccount(host.snapshot, authIndex);
  const canManage = host.isOwner && Boolean(live);
  const modelsQuery = useManageQuery(controls, [host.workspaceId, live?.id], "credential_models", "models", { enabled: canManage, ...(live ? { accountId: live.id } : {}), staleTime: 300_000 });
  const creditsQuery = useManageQuery(controls, [host.workspaceId, authIndex], "credit_history", "credit_history", { enabled: canManage && provider === "codex", params: { authIndex }, staleTime: 300_000 });
  const poolsQuery = useManageQuery(controls, [host.workspaceId], "client_pools_get", "client_pools", { enabled: canManage });

  const providerModels = host.snapshot?.proxy?.models?.[provider] ?? [];
  const modelIds = modelsQuery.data?.data.models.map((m) => m.id) ?? providerModels;
  const modelSource = modelsQuery.data ? "As this account reports them to the proxy." : providerModels.length ? `What the proxy serves for ${providerLabel(provider)}; this account's own list loads for owners.` : "";

  const governor = useMemo(() => {
    if (!budget.data) return undefined;
    const accountId = governorAccountId(budget.data.state, authIndex, live?.id ?? detail?.account.accountId);
    if (!accountId) return undefined;
    const verdict = governState(budget.data.state, now).verdict.accounts.find((a) => a.accountId === accountId);
    return buildGovernorView(budget.data.state.policy, verdict, accountId);
  }, [budget.data, authIndex, live?.id, detail?.account.accountId, now]);

  const poolAccounts = useMemo(() => poolAccountsFrom(allAccounts), [allAccounts]);
  const thisPoolAccount = poolAccounts.find((a) => a.authIndex === authIndex);
  const setPoolsDoc = (doc: ProxyClientPoolsWire, etag: string | null) =>
    queryClient.setQueryData(["proxyManage", "client_pools_get", host.workspaceId], { data: { kind: "client_pools", ...doc }, etag });

  const label = providerLabel(provider);
  if (detailQuery.isError) {
    return (
      <main className="mx-auto max-w-[1200px] px-4 py-8 sm:px-6">
        <Breadcrumbs items={[{ label: "Providers", href: "/providers" }, { label, href: `/providers/${encodeURIComponent(provider)}` }, { label: "Account" }]} />
        <div role="alert" className="mt-6 rounded-xl border border-destructive/40 bg-destructive/8 p-4 text-sm text-destructive">
          Could not load this account: {(detailQuery.error as Error)?.message ?? "unknown error"}. Accounts are visible to workspace owners only, and only once the runner has reported them.
        </div>
      </main>
    );
  }
  if (!detail) {
    return (
      <main className="mx-auto max-w-[1200px] px-4 py-8 sm:px-6" aria-busy>
        <div className="h-24 animate-pulse rounded-2xl bg-muted/60" />
        <div className="mt-4 h-64 animate-pulse rounded-2xl bg-muted/60" />
      </main>
    );
  }

  const identity = buildIdentity(detail, live, now);
  const windows = buildQuotaWindows(detail, history, now, now.getTime() - RANGE_MS[range]);
  const usage = buildUsage(detail);
  const cooldowns = buildCooldowns(detail, live, now);
  const lifecycle = buildTokenLifecycle(detail, live, now);
  const timeline = events.map((event) => describeEvent(event, now, controls.viewerId));
  const audit = buildAuditTrail({
    events,
    policyChanges: budget.data?.policyChanges ?? [],
    accountName: accountNamer(allAccounts.length ? allAccounts : [detail.account]),
    viewerId: controls.viewerId,
    now,
    ...(governor ? { accountId: governor.accountId } : live ? { accountId: live.id } : {}),
  });
  const revert = makeReverter(controls, budget.policy, budget.savePolicy);

  return (
    <main className="mx-auto flex max-w-[1200px] flex-col gap-5 px-4 py-8 sm:px-6">
      <Breadcrumbs items={[{ label: "Providers", href: "/providers" }, { label, href: `/providers/${encodeURIComponent(provider)}` }, { label: identity.name }]} />
      <IdentityHeader identity={identity} />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          Showing the last {RANGE_LABELS[range]}
          {live ? "" : " · not in the latest heartbeat, so live state and controls are unavailable"}
        </span>
        <RangePicker value={range} onChange={setRange} />
      </div>

      {canManage && live ? <AccountActions live={live} controls={controls} signIn={signIn} hasCooldowns={cooldowns.length > 0} /> : null}

      <Section title="Quota windows" aside={<span className="text-xs text-muted-foreground">Header readings and the proxy host's poller; the newer wins</span>} testId="account-quota">
        <QuotaWindows windows={windows} from={now.getTime() - RANGE_MS[range]} to={now.getTime()} />
      </Section>

      {governor && budget.policy ? (
        host.isOwner && thisPoolAccount ? (
          <GovernorCard
            view={governor}
            policy={budget.policy}
            savePolicy={budget.savePolicy}
            account={thisPoolAccount}
            accounts={poolAccounts}
            controls={controls}
            pools={poolsQuery.data ? { doc: poolsQuery.data.data, etag: poolsQuery.data.etag, callers: host.snapshot?.proxy?.callers, onDocument: setPoolsDoc } : null}
          />
        ) : (
          <Section title="The governor's view" testId="governor-card">
            <GovernorSummary view={governor} />
          </Section>
        )
      ) : null}

      <UsageSections usage={usage} />

      <CooldownsAndToken cooldowns={cooldowns} lifecycle={lifecycle} />

      {canManage && live ? <RoutingCard live={live} models={modelIds} controls={controls} /> : null}
      {canManage && live && provider === "codex" ? (
        <ResetCredits live={live} history={(creditsQuery.data?.data.credits ?? []) as ProxyCreditObservationWire[]} controls={controls} now={now} />
      ) : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <Section title="What happened" testId="account-history">
          <EventTimeline lines={timeline} />
        </Section>
        <Section title="Runs it served">
          <RunsServed runs={buildRuns(runs, now)} />
        </Section>
      </div>

      <Section title="Models it can serve">
        <ModelsServed models={buildModels(modelIds, live)} source={modelSource} />
      </Section>

      <AuditTrail entries={audit} revert={revert} canRevert={host.isOwner} title="Changes to this account" empty="No one has changed this account from Bob yet." />
    </main>
  );
}
