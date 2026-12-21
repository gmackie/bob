import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { router } from "expo-router";
import { useQueries, useQuery } from "@tanstack/react-query";
import { buildPoolGrid, dedupeAccounts } from "@bob/ws/accounts";
import type {
  AccountCardModel,
  AccountDetailWire,
  AccountsListWire,
  AccountUsageListWire,
  ResetTimeline,
  WeeklyCompareRow,
} from "@bob/ws/accounts";

import { colors } from "~/lib/colors";
import { rpc } from "~/utils/api";

import { ACCOUNT_TONE_COLOR, Bar, Dot, MeterRow, Muted, RangeToggle, Section, SparkBars } from "./AccountsUi";
import type { PhoneProxyHost } from "./accounts-host-model";
import { buildProviderAccounts } from "./provider-screen-model";
import type { PhoneRange } from "./quota-chart-model";
import { loadFailure } from "./load-state";
import { useClock, useManageQuery, useProxyManage } from "./use-accounts";

/**
 * A provider's accounts on the phone (2026-12-20 plan, Phase 5): one card
 * per account (meters, who may use it, requests over the range), the next
 * resets and the weekly comparison, as the web's provider page shows them.
 * Owner-only data: for anyone else the accounts RPCs refuse, and the section
 * says so instead of showing empty cards.
 */

const CALLER_COLORS: Record<string, string> = { bob: colors.primary, server: colors.warning, interactive: colors.secondaryForeground };

function AccountCard({ card }: { card: AccountCardModel }) {
  const href = card.href;
  return (
    <Pressable
      onPress={href ? () => router.push(href) : undefined}
      disabled={!href}
      accessibilityRole={href ? "button" : undefined}
      accessibilityLabel={href ? `Open ${card.name}: ${card.statusLabel}` : undefined}
      className="border-border bg-card mb-3 rounded-2xl border p-4 active:opacity-80"
      testID={`account-card-${card.key}`}
    >
      <View className="flex-row items-center gap-2">
        <Dot color={ACCOUNT_TONE_COLOR[card.tone]} />
        <Text className="text-foreground flex-1 text-sm font-semibold" numberOfLines={1}>
          {card.name}
        </Text>
        <Text className="text-xs" style={{ color: ACCOUNT_TONE_COLOR[card.tone] }}>
          {card.statusLabel}
        </Text>
        {href ? <Text className="text-muted text-xs">›</Text> : null}
      </View>
      <Text className="text-muted mt-1 text-xs leading-4" numberOfLines={2}>
        {card.sub}
      </Text>
      {card.chips.length ? (
        <View className="mt-2 flex-row flex-wrap gap-1.5">
          {card.chips.map((chip) => (
            <View key={chip.label} className="border-border rounded-full border px-2 py-0.5" accessible accessibilityLabel={chip.title}>
              <Text className="text-muted text-[11px]">{chip.label}</Text>
            </View>
          ))}
        </View>
      ) : null}
      {card.meters.map((meter) => (
        <MeterRow key={meter.window} meter={meter} />
      ))}
      <View className="mt-3 flex-row gap-3">
        {card.stats.map((stat) => (
          <View key={stat.label} className="flex-1">
            <Text className="text-foreground text-sm font-semibold">{stat.value}</Text>
            <Text className="text-muted text-[10px] uppercase">{stat.label}</Text>
          </View>
        ))}
        {typeof card.inFlight === "number" ? (
          <View className="flex-1">
            <Text className="text-foreground text-sm font-semibold">{card.inFlight}</Text>
            <Text className="text-muted text-[10px] uppercase">In flight</Text>
          </View>
        ) : null}
      </View>
      <View className="mt-2">
        <SparkBars bars={card.spark} />
      </View>
    </Pressable>
  );
}

function ResetTrack({ timeline }: { timeline: ResetTimeline }) {
  return (
    <View className="mt-2 gap-2">
      {timeline.rows.map((row) => (
        <View key={row.key}>
          <Text className="text-muted text-[11px]" numberOfLines={1}>
            {row.name}
          </Text>
          <View className="mt-1 h-3 rounded" style={{ backgroundColor: colors.secondary }}>
            {timeline.days.map((day) => (
              <View key={day.label + day.offsetPct} style={{ position: "absolute", left: `${day.offsetPct}%`, top: 0, bottom: 0, width: 1, backgroundColor: colors.border }} />
            ))}
            {row.markers.map((marker) => (
              <View
                key={marker.key}
                accessible
                accessibilityLabel={marker.title}
                style={{ position: "absolute", left: `${Math.min(97, marker.offsetPct)}%`, top: 1, width: 8, height: 8, borderRadius: 4, backgroundColor: marker.window === "weekly" ? colors.primary : colors.secondaryForeground }}
              />
            ))}
          </View>
        </View>
      ))}
      <View className="flex-row justify-between">
        {timeline.days.map((day) => (
          <Text key={day.label + day.offsetPct} className="text-muted text-[10px]">
            {day.label}
          </Text>
        ))}
      </View>
    </View>
  );
}

function WeeklyCompare({ rows, rangeLabel }: { rows: readonly WeeklyCompareRow[]; rangeLabel: string }) {
  return (
    <View className="gap-3">
      {rows.map((row) => (
        <View key={row.key}>
          <View className="flex-row items-baseline justify-between gap-2">
            <Text className="text-foreground flex-1 text-xs font-medium" numberOfLines={1}>
              {row.name}
            </Text>
            <Text className="text-muted text-[11px]">{row.sharePct}% of the provider's tokens</Text>
          </View>
          <Text className="text-muted mt-0.5 text-[11px]">{row.weekLabel}</Text>
          {row.weekUsedPct !== null ? (
            <View className="mt-1">
              <Bar pct={row.weekUsedPct} color={row.weekUsedPct >= 85 ? colors.danger : row.weekUsedPct >= 50 ? colors.warning : colors.primary} />
            </View>
          ) : null}
          {row.totalTokens > 0 ? (
            <View className="mt-1 h-1.5 flex-row overflow-hidden rounded-full" accessible accessibilityLabel={`Tokens over ${rangeLabel} by caller: ${row.callers.map((c) => `${c.label} ${c.pct}%`).join(", ")}`}>
              {row.callers.map((caller) => (caller.pct > 0 ? <View key={caller.caller} style={{ width: `${caller.pct}%`, backgroundColor: CALLER_COLORS[caller.caller] ?? colors.muted }} /> : null))}
            </View>
          ) : null}
          {row.totalTokens > 0 ? (
            <Text className="text-muted mt-0.5 text-[10px]">{row.callers.filter((c) => c.pct > 0).map((c) => `${c.label} ${c.pct}%`).join(" · ")}</Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

export function ProviderAccountsSection({ provider, host }: { provider: string; host: PhoneProxyHost }) {
  const now = useClock();
  const [range, setRange] = useState<PhoneRange>("24h");
  const manage = useProxyManage(host.canManage ? host.workspaceId : null);

  const listQuery = useQuery(rpc("accounts.list").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  // SAFETY: accounts.* answer Record<string, unknown> on the wire; the
  // handler builds them as the @bob/ws/accounts wire types read here.
  const list = listQuery.data as unknown as AccountsListWire | undefined;
  const accounts = useMemo(() => dedupeAccounts(list?.accounts ?? []).filter((a) => a.provider === provider), [list, provider]);
  const indexes = accounts.map((a) => a.authIndex).filter((idx): idx is string => Boolean(idx));

  const usageQueries = useQueries({
    queries: indexes.map((authIndex) => rpc("accounts.usage").queryOptions({ range, by: "hour", authIndex }, { staleTime: 60_000, retry: false })),
  });
  const detailQueries = useQueries({
    queries: indexes.map((authIndex) => rpc("accounts.detail").queryOptions({ authIndex, range }, { staleTime: 60_000, retry: false })),
  });
  const usage = Object.fromEntries(indexes.map((idx, i) => [idx, (usageQueries[i]?.data as unknown as AccountUsageListWire | undefined)?.rows]));
  const details = Object.fromEntries(indexes.map((idx, i) => [idx, detailQueries[i]?.data as unknown as AccountDetailWire | undefined]));

  const poolsQuery = useManageQuery(manage, [host.workspaceId], "client_pools_get", "client_pools", { enabled: host.canManage });
  const callersKey = JSON.stringify(host.snapshot?.proxy?.callers ?? null);
  const grid = useMemo(() => {
    if (!poolsQuery.data) return undefined;
    const callers = JSON.parse(callersKey) as { bob: string[]; server: string[] } | null;
    return buildPoolGrid(poolsQuery.data.data, callers ?? undefined);
  }, [poolsQuery.data, callersKey]);

  const model = buildProviderAccounts({ accounts, provider, snapshot: host.snapshot, usage, details, ...(grid ? { grid } : {}), range, now });
  const rangeLabel = range === "24h" ? "the last 24 hours" : "the last week";

  const failure = loadFailure(listQuery.error, list !== undefined);
  if (failure?.blocking) {
    return (
      <Section title="Accounts on the proxy" testID="provider-accounts-forbidden">
        <Muted>{failure.text}</Muted>
      </Section>
    );
  }

  return (
    <View className="mb-2" testID="provider-accounts">
      <View className="mb-3 flex-row items-center justify-between gap-2">
        <View className="flex-1">
          <Text className="text-foreground text-lg font-semibold">Accounts on the proxy</Text>
          <Text className="text-muted text-xs">{listQuery.isLoading ? "Loading…" : model.headline}</Text>
        </View>
        <RangeToggle value={range} onChange={setRange} />
      </View>

      {listQuery.isLoading ? (
        <View className="items-center py-6">
          <ActivityIndicator color={colors.muted} />
        </View>
      ) : model.empty ? (
        <Section title="No accounts">
          <Muted>No account for this provider has reported through the proxy.</Muted>
        </Section>
      ) : (
        <>
          {model.cards.map((card) => (
            <AccountCard key={card.key} card={card} />
          ))}
          <Section title="Resets in the next 7 days">
            {model.upcoming.length === 0 ? (
              <Muted>No reset is known in the next week.</Muted>
            ) : (
              <>
                {model.upcoming.map((reset) => (
                  <Text key={reset.key} className="text-foreground mb-1 text-xs leading-4">
                    {reset.text}
                  </Text>
                ))}
                <ResetTrack timeline={model.timeline} />
              </>
            )}
          </Section>
          <Section title="Weekly use, account by account" aside={`tokens over ${rangeLabel}`}>
            <WeeklyCompare rows={model.compare} rangeLabel={rangeLabel} />
          </Section>
          {model.unmetered ? <Muted>{model.unmetered}</Muted> : null}
        </>
      )}
    </View>
  );
}
