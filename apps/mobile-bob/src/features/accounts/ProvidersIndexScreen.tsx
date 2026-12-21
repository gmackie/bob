import { useMemo } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, Text, View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { buildProvidersIndex, dedupeAccounts } from "@bob/ws/accounts";
import type { AccountsListWire, ProviderIndexRow } from "@bob/ws/accounts";

import { colors } from "~/lib/colors";
import { rpc } from "~/utils/api";

import { Bar, Dot, Muted, Section } from "./AccountsUi";
import { loadFailure } from "./load-state";
import { useAccountsHost, useClock, usePulledRefresh } from "./use-accounts";

/**
 * /providers on the phone (2026-12-20 plan, Phase 5): one row per provider
 * the inference proxy holds accounts for, as the web's providers index reads
 * it (@bob/ws/accounts buildProvidersIndex). Pools for every caller at once,
 * proxy-wide routing and the audit trail stay on the web.
 */

const ROW_TONE: Record<ProviderIndexRow["tone"], string> = { ok: colors.success, warn: colors.warning, bad: colors.danger, idle: colors.muted };

function ProviderRow({ row }: { row: ProviderIndexRow }) {
  return (
    <Pressable
      onPress={() => router.push(row.href)}
      accessibilityRole="button"
      accessibilityLabel={`Open ${row.label}: ${row.statusLabel}`}
      className="border-border bg-card mb-3 rounded-2xl border p-4 active:opacity-80"
      testID={`provider-row-${row.provider}`}
    >
      <View className="flex-row items-center gap-2">
        <Dot color={ROW_TONE[row.tone]} />
        <Text className="text-foreground flex-1 text-base font-semibold">{row.label}</Text>
        <Text className="text-muted text-xs">
          {row.accounts} account{row.accounts === 1 ? "" : "s"}
          {row.inFlight !== null ? ` · ${row.inFlight} in flight` : ""}
        </Text>
      </View>
      <Text className="text-muted mt-1 text-xs">{row.statusLabel}</Text>
      {row.capacityLeftPct !== null ? (
        <View className="mt-3">
          <Bar pct={row.capacityLeftPct} color={row.capacityLeftPct < 15 ? colors.danger : row.capacityLeftPct < 50 ? colors.warning : colors.primary} />
        </View>
      ) : null}
      <Text className="text-foreground mt-2 text-xs">{row.capacityLabel}</Text>
      <Text className="text-muted mt-1 text-xs" numberOfLines={2}>
        Next reset: {row.nextResetLabel}
      </Text>
      <Text className="text-muted mt-1 text-xs" numberOfLines={2}>
        {row.usageLabel}
      </Text>
    </Pressable>
  );
}

export function ProvidersIndexScreen() {
  const now = useClock();
  const host = useAccountsHost();
  const listQuery = useQuery(rpc("accounts.list").queryOptions({}, { refetchInterval: 60_000, staleTime: 20_000, retry: false }));
  // SAFETY: accounts.list answers Record<string, unknown> on the wire; the
  // handler builds it as AccountsListWire.
  const accounts = useMemo(() => dedupeAccounts((listQuery.data as unknown as AccountsListWire | undefined)?.accounts ?? []), [listQuery.data]);
  const rows = buildProvidersIndex(accounts, host.snapshot, now);
  const failure = loadFailure(listQuery.error, listQuery.data !== undefined);
  const pull = usePulledRefresh(listQuery.refetch);

  return (
    <ScrollView
      className="bg-background flex-1"
      contentContainerClassName="p-4 pb-12"
      refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.onRefresh} tintColor={colors.muted} />}
    >
      <Text className="text-muted mb-4 text-sm leading-5">
        Every subscription account the inference proxy holds: how full it is, who is using it, and when it resets.
      </Text>

      {listQuery.isLoading ? (
        <View className="items-center py-10">
          <ActivityIndicator color={colors.muted} />
        </View>
      ) : failure?.blocking ? (
        <Section title="Not available">
          <Muted>{failure.text}</Muted>
        </Section>
      ) : rows.length === 0 ? (
        <Section title="No accounts yet">
          <Muted>No account has reported through the inference proxy in the last day.</Muted>
        </Section>
      ) : (
        rows.map((row) => <ProviderRow key={row.provider} row={row} />)
      )}

      {failure && !failure.blocking ? <Muted>{failure.text}</Muted> : null}
      {host.note ? <Muted>{host.note}</Muted> : null}
      <Muted>The pools editor for every account at once, proxy-wide routing and the full audit trail are on the web.</Muted>
    </ScrollView>
  );
}
