"use client";

/**
 * /providers/[provider]/accounts/[authIndex]: one provider account (2026-12-20
 * plan, Phases 3 and 4). Everything Bob knows about it over a range: quota
 * windows with history, usage by model and caller, tokens, failures and
 * latency, cooldowns and the token, what happened to it, the runs it served
 * and the models it serves, plus the governor's view.
 */

import { use, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { governState, providerLabel } from "@bob/ws";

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
  liveAccount,
  RANGE_LABELS,
  type AccountDetailWire,
  type AccountEventWire,
  type AccountRunWire,
  type QuotaPointWire,
} from "~/components/accounts/accounts-model";
import { describeEvent } from "~/components/accounts/events-model";
import { useBudgetPolicy, useClock, useProxyHost, useRangeParam } from "~/components/accounts/use-proxy-host";
import { Breadcrumbs } from "~/components/layout/breadcrumbs";
import { useBobQueryClient } from "~/rpc/react";

const RANGE_MS = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, "90d": 90 * 86_400_000 } as const;

export default function AccountPage({ params }: { params: Promise<{ provider: string; authIndex: string }> }) {
  const { provider, authIndex: rawIndex } = use(params);
  const authIndex = decodeURIComponent(rawIndex);
  const bobQuery = useBobQueryClient();
  const now = useClock();
  const [range, setRange] = useRangeParam();
  const host = useProxyHost();
  const budget = useBudgetPolicy();

  const detailQuery = useQuery(bobQuery("accounts.detail").queryOptions({ authIndex, range }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const detail = detailQuery.data as unknown as AccountDetailWire | undefined;
  const historyQuery = useQuery(bobQuery("accounts.quotaHistory").queryOptions({ authIndex, range }, { staleTime: 120_000, retry: false }));
  const history = ((historyQuery.data as unknown as { points?: QuotaPointWire[] } | undefined)?.points ?? []) as QuotaPointWire[];
  const eventsQuery = useQuery(bobQuery("accounts.events").queryOptions({ authIndex, limit: 100 }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const events = ((eventsQuery.data as unknown as { events?: AccountEventWire[] } | undefined)?.events ?? []) as AccountEventWire[];
  const runsQuery = useQuery(bobQuery("accounts.topRuns").queryOptions({ authIndex, range, limit: 20 }, { staleTime: 120_000, retry: false }));
  const runs = ((runsQuery.data as unknown as { runs?: AccountRunWire[] } | undefined)?.runs ?? []) as AccountRunWire[];

  const live = liveAccount(host.snapshot, authIndex);

  const providerModels = host.snapshot?.proxy?.models?.[provider] ?? [];
  const modelIds = providerModels;
  const modelSource = providerModels.length ? `What the proxy serves for ${providerLabel(provider)}.` : "";

  const governor = useMemo(() => {
    if (!budget.data) return undefined;
    const accountId = governorAccountId(budget.data.state, authIndex, live?.id ?? detail?.account.accountId);
    if (!accountId) return undefined;
    const verdict = governState(budget.data.state, now).verdict.accounts.find((a) => a.accountId === accountId);
    return buildGovernorView(budget.data.state.policy, verdict, accountId);
  }, [budget.data, authIndex, live?.id, detail?.account.accountId, now]);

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
  const windows = buildQuotaWindows(detail, history, now);
  const usage = buildUsage(detail);
  const cooldowns = buildCooldowns(detail, live, now);
  const lifecycle = buildTokenLifecycle(detail, live, now);
  const timeline = events.map((event) => describeEvent(event, now));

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

      <Section title="Quota windows" aside={<span className="text-xs text-muted-foreground">Header readings and the proxy host's poller; the newer wins</span>} testId="account-quota">
        <QuotaWindows windows={windows} from={now.getTime() - RANGE_MS[range]} to={now.getTime()} />
      </Section>

      {governor ? (
        <Section title="The governor's view" testId="governor-card">
          <GovernorSummary view={governor} />
        </Section>
      ) : null}

      <UsageSections usage={usage} />

      <CooldownsAndToken cooldowns={cooldowns} lifecycle={lifecycle} />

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
    </main>
  );
}
