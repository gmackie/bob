import { useMemo, useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProxyClientPoolsWire, ProxyCreditObservationWire } from "@bob/ws";
import { buildProxyPanel, governState, providerLabel } from "@bob/ws";
import { buildGovernorView, dedupeAccounts, governorAccountId, liveAccount, poolAccountsFrom } from "@bob/ws/accounts";
import type {
  AccountDetailWire,
  AccountEventWire,
  AccountRunWire,
  AccountsListWire,
  GovernorView,
  QuotaPointWire,
} from "@bob/ws/accounts";

import { colors } from "~/lib/colors";
import { ProxyAccountActions, SignInSection } from "~/features/nodes/ProxyAccountActions";
import { useProxyActions } from "~/features/nodes/use-proxy-actions";
import { useProxySignIn } from "~/features/nodes/use-proxy-sign-in";
import { authClient } from "~/utils/auth";
import { rpc } from "~/utils/api";

import { buildAccountScreen } from "./account-screen-model";
import type { AccountScreenModel } from "./account-screen-model";
import { PoolSwitches, PriorityWeight, ResetCredits } from "./AccountControls";
import { ACCOUNT_TONE_COLOR, Bar, Dot, LINE_TONE_COLOR, MeterRow, Muted, Notice, QuotaBars, RangeToggle, Section, SmallButton } from "./AccountsUi";
import type { PhoneRange } from "./quota-chart-model";
import { loadFailure } from "./load-state";
import { useAccountsHost, useBudgetPolicy, useClock, useManageQuery, useProxyManage, usePulledRefresh } from "./use-accounts";
import type { BudgetStateResponse } from "./use-accounts";

/**
 * /providers/<provider>/accounts/<authIndex> on the phone (2026-12-20 plan,
 * Phase 5): what the web's account page shows, read through the same
 * @bob/ws/accounts models, with each quota window as a 24-hour and a weekly
 * chart. Owners whose heartbeat lists the account also get its controls.
 * Pushes deep-link here.
 */

function UsageTable({ rows, empty }: { rows: AccountScreenModel["usage"]["byModel"]; empty: string }) {
  if (rows.length === 0) return <Muted>{empty}</Muted>;
  return (
    <View>
      {rows.map((row) => (
        <View key={row.key} className="border-border border-t py-2">
          <View className="flex-row items-baseline justify-between gap-2">
            <Text className="text-foreground flex-1 font-mono text-xs" numberOfLines={1}>
              {row.label}
            </Text>
            <Text className="text-foreground text-xs font-semibold">{row.tokens}</Text>
          </View>
          <View className="mt-1">
            <Bar pct={row.sharePct} color={colors.primary} height={4} />
          </View>
          <Text className="text-muted mt-1 text-[11px]">
            {row.requests} requests · {row.failed} failed · p95 {row.p95}
          </Text>
        </View>
      ))}
    </View>
  );
}

function GovernorSummary({ view }: { view: GovernorView }) {
  return (
    <View>
      <Text className="text-foreground text-xs leading-5">{view.why}</Text>
      <View className="mt-2 flex-row flex-wrap gap-x-4 gap-y-1">
        {[
          ["Slots", `${view.slots}`],
          ["Running", `${view.active}`],
          ["Reserve", `${view.effectiveReservePct}%`],
          ["Landing", `${view.projectedLandingPct}% of ${view.landingTargetPct}%`],
          ["5-hour ceiling", `${view.shortCeilingPct}%`],
        ].map(([label, value]) => (
          <Text key={label} className="text-muted text-[11px]">
            {label} <Text className="text-foreground">{value}</Text>
          </Text>
        ))}
      </View>
      {view.overridden.length ? <Muted>This account overrides: {view.overridden.join(", ")}. Overrides are edited on the web.</Muted> : null}
    </View>
  );
}

/** The governor's view of this account, from budget.state (owner-only; absent for anyone else). */
function governorView(state: BudgetStateResponse["state"] | undefined, authIndex: string, fallbackId: string | undefined, now: Date): GovernorView | undefined {
  if (!state) return undefined;
  const accountId = governorAccountId(state, authIndex, fallbackId);
  if (!accountId) return undefined;
  const verdict = governState(state, now).verdict.accounts.find((a) => a.accountId === accountId);
  return buildGovernorView(state.policy, verdict, accountId);
}

export function AccountScreen({ provider, authIndex }: { provider: string; authIndex: string }) {
  const queryClient = useQueryClient();
  const now = useClock();
  const [range, setRange] = useState<PhoneRange>("24h");
  const { data: session } = authClient.useSession();
  const host = useAccountsHost();
  const live = liveAccount(host.snapshot, authIndex);
  const canManage = host.canManage && Boolean(live);
  // Bound to the owner's workspace, not to this heartbeat listing the
  // account, so a sign-in in progress keeps polling if one heartbeat misses
  // it. Each control below still renders only while the account is listed.
  const actingWorkspace = host.canManage ? host.workspaceId : null;
  const manage = useProxyManage(actingWorkspace);
  const actions = useProxyActions(actingWorkspace);
  const signIn = useProxySignIn(actingWorkspace);
  const budget = useBudgetPolicy();

  const detailQuery = useQuery(rpc("accounts.detail").queryOptions({ authIndex, range }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  // SAFETY: accounts.* answer Record<string, unknown> on the wire; the
  // handler builds them as the @bob/ws/accounts wire types read here.
  const detail = detailQuery.data as unknown as AccountDetailWire | undefined;
  // A week of readings always: the weekly chart and the week-over-week comparison need it.
  const historyQuery = useQuery(rpc("accounts.quotaHistory").queryOptions({ authIndex, range: "7d" }, { staleTime: 120_000, retry: false }));
  const history = ((historyQuery.data as unknown as { points?: QuotaPointWire[] } | undefined)?.points ?? []) as QuotaPointWire[];
  const eventsQuery = useQuery(rpc("accounts.events").queryOptions({ authIndex, limit: 50 }, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  const events = ((eventsQuery.data as unknown as { events?: AccountEventWire[] } | undefined)?.events ?? []) as AccountEventWire[];
  const runsQuery = useQuery(rpc("accounts.topRuns").queryOptions({ authIndex, range, limit: 10 }, { staleTime: 120_000, retry: false }));
  const runs = ((runsQuery.data as unknown as { runs?: AccountRunWire[] } | undefined)?.runs ?? []) as AccountRunWire[];
  const listQuery = useQuery(rpc("accounts.list").queryOptions({}, { staleTime: 60_000, retry: false }));
  const allAccounts = useMemo(() => dedupeAccounts((listQuery.data as unknown as AccountsListWire | undefined)?.accounts ?? []), [listQuery.data]);

  const modelsQuery = useManageQuery(manage, [host.workspaceId, live?.id], "credential_models", "models", { enabled: canManage, ...(live ? { accountId: live.id } : {}), staleTime: 300_000 });
  const creditsQuery = useManageQuery(manage, [host.workspaceId, authIndex], "credit_history", "credit_history", { enabled: canManage && provider === "codex", params: { authIndex }, staleTime: 300_000 });
  const poolsQuery = useManageQuery(manage, [host.workspaceId], "client_pools_get", "client_pools", { enabled: canManage });

  const providerModels = host.snapshot?.proxy?.models?.[provider] ?? [];
  const modelIds = modelsQuery.data?.data.models.map((m) => m.id) ?? providerModels;

  const governor = governorView(budget.data?.state, authIndex, live?.id ?? detail?.account.accountId, now);

  const poolAccounts = useMemo(() => poolAccountsFrom(allAccounts), [allAccounts]);
  const thisPoolAccount = poolAccounts.find((a) => a.authIndex === authIndex);
  const panelAccount = buildProxyPanel(host.snapshot, now)?.accounts.find((a) => a.authIndex === authIndex);
  const setPoolsDoc = (doc: ProxyClientPoolsWire, etag: string | null) =>
    queryClient.setQueryData(["proxyManage", "client_pools_get", host.workspaceId], { data: { kind: "client_pools", ...doc }, etag });

  // Spins for a pull only; the minute refetches stay silent.
  const pull = usePulledRefresh(() => {
    host.gateway.refresh();
    return Promise.allSettled([
      detailQuery.refetch(),
      historyQuery.refetch(),
      eventsQuery.refetch(),
      runsQuery.refetch(),
      listQuery.refetch(),
      ...(canManage ? [poolsQuery.refetch()] : []),
      budget.refetch(),
    ]);
  });
  const refreshing = pull.refreshing;
  const refresh = pull.onRefresh;
  // A failed refetch keeps the screen (and a half-typed edit or a pending
  // sign-in); only a first load that fails replaces it.
  const failure = loadFailure(detailQuery.error, detail !== undefined);

  if (failure?.blocking) {
    return (
      <View className="bg-background flex-1 p-4">
        <Section title={`${providerLabel(provider)} account`}>
          <Muted>{failure.text}</Muted>
        </Section>
      </View>
    );
  }
  if (!detail) {
    return (
      <View className="bg-background flex-1 items-center justify-center">
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }

  const screen = buildAccountScreen({ detail, history, events, runs, models: modelIds, ...(live ? { live } : {}), range, viewerId: session?.user.id ?? null, now });
  const { identity, usage } = screen;
  const shownResult = actions.sendError ? { ok: false, text: actions.sendError } : host.gateway.lastProxyResult ? { ok: host.gateway.lastProxyResult.ok, text: host.gateway.lastProxyResult.ok ? "The proxy accepted it; the account updates on the next heartbeat." : `The proxy refused: ${host.gateway.lastProxyResult.detail ?? "no answer"}` } : null;

  return (
    <ScrollView
      className="bg-background flex-1"
      contentContainerClassName="p-4 pb-12"
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.muted} />}
      testID="account-screen"
    >
      {failure ? <Muted>{failure.text}</Muted> : null}
      <View className="mb-4" testID="account-identity">
        <Text className="text-xs font-semibold uppercase tracking-[0.18em]" style={{ color: colors.primary }}>
          {identity.providerLabel} account
        </Text>
        <View className="mt-1 flex-row items-center gap-2">
          <Dot color={ACCOUNT_TONE_COLOR[identity.tone]} size={12} />
          <Text className="text-foreground flex-1 text-2xl font-semibold" numberOfLines={1}>
            {identity.name}
          </Text>
        </View>
        <Text className="mt-1 text-sm" style={{ color: ACCOUNT_TONE_COLOR[identity.tone] }}>
          {identity.statusLabel}
          {identity.shortIndex ? <Text className="text-muted font-mono text-xs">{`  ${identity.shortIndex}`}</Text> : null}
        </Text>
        {identity.facts.length ? (
          <View className="mt-2 gap-0.5">
            {identity.facts.map((fact) => (
              <Text key={fact.label} className="text-muted text-xs">
                {fact.label}: <Text className="text-foreground">{fact.value}</Text>
              </Text>
            ))}
          </View>
        ) : null}
      </View>

      <View className="mb-4 flex-row items-center justify-between gap-2">
        <Text className="text-muted flex-1 text-xs">Usage over {screen.rangeLabel}</Text>
        <RangeToggle value={range} onChange={setRange} />
      </View>
      {screen.liveNote ? <Muted>{screen.liveNote}</Muted> : null}
      {host.note ? <Muted>{host.note}</Muted> : null}

      {canManage && panelAccount ? (
        <Section title="Actions" testID="account-actions">
          <ProxyAccountActions account={panelAccount} actions={actions} signIn={signIn} omit={["reset_cooldown"]} />
          <View className="-mx-4 mt-2">
            <SignInSection signIn={signIn} />
          </View>
          <Notice notice={shownResult} />
        </Section>
      ) : null}

      <Section title="Quota windows" aside="headers and the host's poller" testID="account-quota">
        {screen.windows.length === 0 ? (
          <Muted>No quota window reported for this account yet.</Muted>
        ) : (
          screen.windows.map((window) => (
            <View key={window.window} className="border-border mt-2 border-t pt-2">
              {window.current ? <MeterRow meter={window.current} /> : <Text className="text-foreground text-xs font-medium">{window.label} · no current reading</Text>}
              <View className="mt-3 gap-3">
                <QuotaBars chart={window.day} />
                <QuotaBars chart={window.week} />
              </View>
              <Text className="mt-1 text-[11px]" style={{ color: window.weekOverWeek && window.weekOverWeek.deltaPts > 0 ? colors.warning : colors.muted }}>
                {window.weekOverWeek?.label ?? "no reading from a week ago"}
              </Text>
            </View>
          ))
        )}
      </Section>

      {governor ? (
        <Section title="The governor's view" testID="governor-card">
          <GovernorSummary view={governor} />
        </Section>
      ) : null}

      {canManage && thisPoolAccount ? (
        <PoolSwitches
          account={thisPoolAccount}
          accounts={poolAccounts}
          pools={poolsQuery.data ? { doc: poolsQuery.data.data, etag: poolsQuery.data.etag } : null}
          callers={host.snapshot?.proxy?.callers}
          policy={budget.policy}
          savePolicy={budget.savePolicy}
          manage={manage}
          onDocument={setPoolsDoc}
          onReload={() => void poolsQuery.refetch()}
        />
      ) : null}

      <Section title="Failures and latency" testID="account-usage">
        <View className="flex-row gap-2">
          {[
            ["Requests", usage.requests],
            ["Failed", `${usage.failed} · ${usage.failedRate}`],
            ["p50 / p95", `${usage.p50} / ${usage.p95}`],
          ].map(([label, value]) => (
            <View key={label} className="flex-1 rounded-lg px-1 py-2" style={{ backgroundColor: colors.secondary }}>
              <Text className="text-foreground text-center text-sm font-semibold">{value}</Text>
              <Text className="text-muted text-center text-[10px] uppercase">{label}</Text>
            </View>
          ))}
        </View>
        <Muted>Latency is bucketed; p50 and p95 are the bucket bounds. Mean {usage.mean}.</Muted>
      </Section>

      <Section title="Tokens" aside={`${usage.totalTokens} in total`}>
        {usage.empty ? (
          <Muted>No tokens in this range.</Muted>
        ) : (
          usage.tokens.map((slice) => (
            <View key={slice.key} className="mt-1.5 flex-row items-center gap-2">
              <Text className="text-muted w-24 text-xs">{slice.label}</Text>
              <View className="flex-1">
                <Bar pct={slice.pct} color={colors.primary} />
              </View>
              <Text className="text-foreground w-14 text-right text-xs">{slice.value}</Text>
            </View>
          ))
        )}
      </Section>

      <Section title="By model">
        <UsageTable rows={usage.byModel} empty="Nothing in this range." />
      </Section>
      <Section title="By caller">
        <UsageTable rows={usage.byCaller} empty="Nothing in this range." />
      </Section>

      <Section title="Cooldowns and the token" testID="account-cooldowns">
        {screen.cooldowns.length === 0 ? (
          <Muted>No cooldown now.</Muted>
        ) : (
          screen.cooldowns.map((cooldown) => (
            <View key={cooldown.key} className="border-border border-t py-1.5">
              <Text className="text-foreground text-xs font-medium">{cooldown.scope}</Text>
              <Text className="text-muted text-[11px]">
                {cooldown.liftsLabel}
                {cooldown.reason ? ` · ${cooldown.reason}` : ""}
                {cooldown.backoff ? ` · ${cooldown.backoff}` : ""}
              </Text>
            </View>
          ))
        )}
        {canManage && live && screen.cooldowns.length > 0 && live.ref?.authIndex ? (
          <View className="mt-2 flex-row">
            <SmallButton
              label={actions.pending?.action === "reset_cooldown" ? "Clearing…" : "Clear all cooldowns"}
              disabled={actions.busy}
              testID="account-clear-cooldowns"
              onPress={() =>
                Alert.alert(`Clear ${identity.name}'s cooldowns?`, "The proxy clears every cooldown on this account at once and starts sending it requests again.", [
                  { text: "Cancel", style: "cancel" },
                  { text: "Clear", onPress: () => actions.send("reset_cooldown", live.id) },
                ])
              }
            />
          </View>
        ) : null}
        <View className="mt-3">
          {screen.lifecycle.length === 0 ? (
            <Muted>The proxy reported nothing about this account's token.</Muted>
          ) : (
            screen.lifecycle.map((row) => (
              <View key={row.label} className="flex-row justify-between gap-3 py-0.5">
                <Text className="text-muted text-xs">{row.label}</Text>
                <Text className="flex-1 text-right text-xs" style={{ color: LINE_TONE_COLOR[row.tone] }}>
                  {row.value}
                </Text>
              </View>
            ))
          )}
        </View>
      </Section>

      {canManage && live ? <PriorityWeight live={live} manage={manage} /> : null}
      {canManage && live && provider === "codex" ? (
        <ResetCredits live={live} history={(creditsQuery.data?.data.credits ?? []) as ProxyCreditObservationWire[]} manage={manage} now={now} />
      ) : null}

      <Section title="What happened" testID="account-history">
        {screen.timeline.length === 0 ? (
          <Muted>Nothing recorded for this account yet.</Muted>
        ) : (
          screen.timeline.map((line) => (
            <View key={line.id} className="border-border flex-row gap-2 border-t py-1.5">
              <View className="pt-1">
                <Dot color={LINE_TONE_COLOR[line.tone]} size={6} />
              </View>
              <View className="flex-1">
                <Text className="text-foreground text-xs">{line.title}</Text>
                {line.detail ? <Text className="text-muted text-[11px]">{line.detail}</Text> : null}
                <Text className="text-muted text-[10px]">
                  {line.whenLabel} · {line.agoLabel} · {line.actor}
                </Text>
              </View>
            </View>
          ))
        )}
      </Section>

      <Section title="Runs it served">
        {screen.runs.length === 0 ? (
          <Muted>No Bob run used this account in this range.</Muted>
        ) : (
          screen.runs.map((run) => (
            <Pressable key={run.key} onPress={() => router.push(run.href)} accessibilityRole="button" className="border-border border-t py-2 active:opacity-70">
              <View className="flex-row items-baseline gap-2">
                <Text className="text-foreground flex-1 text-xs font-medium" numberOfLines={1}>
                  {run.title}
                </Text>
                <Text className="text-muted text-[11px]">{run.status}</Text>
              </View>
              <Text className="text-muted text-[11px]" numberOfLines={1}>
                {run.tokens} · {run.requests} · {run.whenLabel}
              </Text>
            </Pressable>
          ))
        )}
      </Section>

      <Section title="Models it can serve">
        {screen.models.length === 0 ? (
          <Muted>The proxy has not listed this account's models.</Muted>
        ) : (
          <View className="flex-row flex-wrap gap-1.5">
            {screen.models.map((model) => (
              <View key={model.id} className="rounded-full border px-2 py-0.5" style={{ borderColor: model.excluded ? colors.danger : colors.border }}>
                <Text className="font-mono text-[11px]" style={{ color: model.excluded ? colors.danger : colors.secondaryForeground, textDecorationLine: model.excluded ? "line-through" : "none" }}>
                  {model.id}
                </Text>
              </View>
            ))}
          </View>
        )}
      </Section>
    </ScrollView>
  );
}
