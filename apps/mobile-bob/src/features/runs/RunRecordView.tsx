import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import * as WebBrowser from "expo-web-browser";
import { useQuery } from "@tanstack/react-query";

import { EmptyState } from "~/components/ui";
import { colors } from "~/lib/colors";
import { rpc } from "~/utils/api";
import { buildRunRecordView } from "./run-record-model";
import { buildServedBy, SERVED_BY_EMPTY } from "./served-by-model";

/**
 * A run record, for runs with no session transcript to open.
 */

const TONE_COLOR = {
  running: colors.accent,
  attention: colors.warning,
  success: colors.success,
  failure: colors.danger,
  idle: colors.muted,
} as const;

export interface RunRecordViewProps {
  runId: string;
  onOpenSession?: (sessionId: string) => void;
  onOpenWorkItem?: (workItemId: string) => void;
  /**
   * Opens a "Served by" account. Only the phone's run screen passes it, and
   * only for owners: the tablet's split layout has no stack to push the
   * account screen on, and the account screen is owner-only.
   */
  onOpenAccount?: (href: string) => void;
}

function Action({
  label,
  onPress,
  primary,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      className="items-center justify-center rounded-md px-4 active:opacity-70"
      style={{
        backgroundColor: primary ? colors.primary : colors.secondary,
        minHeight: 44,
      }}
    >
      <Text
        className="text-sm font-semibold"
        style={{ color: primary ? colors.background : colors.foreground }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Which inference-proxy accounts served the run, and what each spent
 * (budget.runUsage), as the web's run page shows it. Any workspace member can
 * read it; rows link to the (owner-only) account screen only when the caller
 * passes `onOpenAccount`. Hidden while loading and when the API refuses.
 */
function ServedBy({ runId, running, onOpenAccount }: { runId: string; running: boolean; onOpenAccount?: (href: string) => void }) {
  const query = useQuery(
    rpc("budget.runUsage").queryOptions(
      { runId },
      { enabled: Boolean(runId), retry: false, refetchInterval: running ? 30_000 : false },
    ),
  );
  if (query.isLoading || query.isError || !query.data) return null;
  const lines = buildServedBy(query.data.served);
  return (
    <View
      className="mb-3 rounded-lg border p-4"
      style={{ borderColor: colors.border, backgroundColor: colors.card }}
      testID="run-served-by"
    >
      <Text className="text-muted text-xs font-semibold tracking-[0.16em] uppercase">
        Served by
      </Text>
      {lines.length === 0 ? (
        <Text className="text-muted mt-2 text-xs leading-5">{SERVED_BY_EMPTY}</Text>
      ) : (
        lines.map((line, index) => {
          const href = onOpenAccount ? line.href : undefined;
          return (
            <Pressable
              key={line.key}
              onPress={href && onOpenAccount ? () => onOpenAccount(href) : undefined}
              disabled={!href}
              accessibilityRole={href ? "link" : undefined}
              accessibilityLabel={href ? `Open ${line.provider} account ${line.account}` : undefined}
              className="py-2 active:opacity-70"
              style={{ borderTopWidth: index === 0 ? 0 : 1, borderTopColor: colors.border }}
            >
              <View className="flex-row items-baseline gap-2">
                <Text className="text-foreground text-sm font-semibold">{line.provider}</Text>
                <Text
                  className="min-w-0 flex-1 font-mono text-xs"
                  style={{ color: href ? colors.primary : colors.muted }}
                  numberOfLines={1}
                >
                  {line.account}
                </Text>
                <Text className="text-muted text-xs">{line.total}</Text>
              </View>
              <Text className="text-muted mt-0.5 font-mono text-[11px]" numberOfLines={1}>
                {line.model}
              </Text>
              <Text className="text-muted text-[11px]">
                {line.tokens} · {line.requests}
              </Text>
            </Pressable>
          );
        })
      )}
    </View>
  );
}

export function RunRecordView({
  runId,
  onOpenSession,
  onOpenWorkItem,
  onOpenAccount,
}: RunRecordViewProps) {
  const runQuery = useQuery(
    rpc("agent.run.get").queryOptions(
      { runId },
      { enabled: Boolean(runId), retry: 1 },
    ),
  );

  if (runQuery.isLoading) {
    return (
      <View className="flex-1 items-center justify-center">
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }

  if (!runQuery.data) {
    return (
      <View className="flex-1 px-4 pt-4">
        <EmptyState
          title="Run not found"
          hint="It may have been removed, or belong to a workspace you no longer have access to."
        />
      </View>
    );
  }

  const view = buildRunRecordView(runQuery.data);
  const toneColor = TONE_COLOR[view.tone];

  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ padding: 16, paddingBottom: 32 }}
    >
      <View
        className="mb-3 rounded-lg border p-4"
        style={{ borderColor: toneColor + "66", backgroundColor: colors.card }}
      >
        <View className="flex-row items-center gap-2">
          <View
            className="h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: toneColor }}
          />
          <Text
            className="text-xs font-semibold tracking-[0.16em] uppercase"
            style={{ color: toneColor }}
          >
            {view.statusLabel}
          </Text>
          <Text className="text-muted text-xs">· {view.title}</Text>
        </View>
        <Text className="text-foreground mt-2 text-base leading-6 font-semibold">
          {view.headline}
        </Text>
      </View>

      {view.facts.length > 0 ? (
        <View
          className="mb-3 rounded-lg border p-4"
          style={{ borderColor: colors.border, backgroundColor: colors.card }}
        >
          {view.facts.map((fact, index) => (
            <View
              key={fact.label}
              className="flex-row items-start justify-between gap-4 py-2"
              style={{
                borderBottomWidth: index === view.facts.length - 1 ? 0 : 1,
                borderBottomColor: colors.border,
              }}
            >
              <Text className="text-muted text-xs font-semibold tracking-wider uppercase">
                {fact.label}
              </Text>
              {fact.url ? (
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={`Open ${fact.label}`}
                  onPress={() => {
                    WebBrowser.openBrowserAsync(fact.url ?? "").catch(
                      () => undefined,
                    );
                  }}
                  className="min-w-0 flex-1 items-end active:opacity-70"
                >
                  <Text
                    className="text-primary text-sm font-semibold"
                    numberOfLines={1}
                  >
                    {fact.value}
                  </Text>
                </Pressable>
              ) : (
                <Text
                  className="text-foreground min-w-0 flex-1 text-right text-sm"
                  numberOfLines={2}
                >
                  {fact.value}
                </Text>
              )}
            </View>
          ))}
        </View>
      ) : null}

      <ServedBy runId={runId} running={view.tone === "running"} {...(onOpenAccount ? { onOpenAccount } : {})} />

      {view.artifacts.length > 0 ? (
        <View
          className="mb-3 rounded-lg border p-4"
          style={{ borderColor: colors.border, backgroundColor: colors.card }}
        >
          <Text className="text-muted text-xs font-semibold tracking-[0.16em] uppercase">
            Artifacts
          </Text>
          {view.artifacts.map((artifact) => (
            <View key={artifact.id} className="mt-2">
              <Text className="text-foreground text-sm font-semibold">
                {artifact.label}
              </Text>
              {artifact.detail ? (
                <Text className="text-muted text-xs" numberOfLines={1}>
                  {artifact.detail}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}

      <View className="gap-2">
        {view.sessionId && onOpenSession ? (
          <Action
            label="Open session"
            primary
            onPress={() => onOpenSession(view.sessionId ?? "")}
          />
        ) : null}
        {view.workItemId && onOpenWorkItem ? (
          <Action
            label="Open work item"
            onPress={() => onOpenWorkItem(view.workItemId ?? "")}
          />
        ) : null}
      </View>
    </ScrollView>
  );
}
