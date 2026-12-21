import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { HostSnapshotWire, ProxyTone } from "@bob/ws";
import { buildProxyPanel } from "@bob/ws";
import { accountHref } from "@bob/ws/accounts";

import { ProxyAccountActions, SignInSection } from "./ProxyAccountActions";
import { useProxyActions } from "./use-proxy-actions";
import { useProxySignIn } from "./use-proxy-sign-in";

/**
 * The inference proxy, on the phone.
 *
 * Same view-model as the web Nodes page (@bob/ws buildProxyPanel), so an
 * account cooling down reads the same on both. Renders nothing for a host
 * that is not routed through a proxy — that is not a problem to report.
 *
 * Actions go through proxyControl.set; the proxy's answer arrives over the
 * gateway socket as `lastResult` and the runner pushes a fresh snapshot right
 * after. Enable, disable and remove ask first: enabling spends the owner's
 * subscription, removing deletes a credential, and a thumb slips.
 *
 * Signing an account in goes through proxyControl.signIn, whose answers come
 * back to this phone only because they carry the provider's sign-in URL.
 */

const DOT: Record<ProxyTone, string> = {
  green: "bg-green-500",
  amber: "bg-amber-500",
  red: "bg-red-500",
  grey: "bg-neutral-400",
};

export function ProxyCard({
  snapshot,
  workspaceId,
  lastResult,
  now,
  onOpenAccount,
}: {
  snapshot: HostSnapshotWire | null;
  /** Present when the viewer may act; without it the card is read-only. */
  workspaceId?: string | null;
  lastResult?: { ok: boolean; detail?: string } | null;
  now?: Date;
  /** Opens an account screen; absent where there is no stack to push it on (the tablet). */
  onOpenAccount?: (href: string) => void;
}) {
  const panel = buildProxyPanel(snapshot, now);
  const [choosingProvider, setChoosingProvider] = useState(false);
  const actions = useProxyActions(workspaceId);
  const { send, pending, busy, sendError } = actions;
  const signIn = useProxySignIn(workspaceId);

  if (!panel) return null;

  const canAct = Boolean(workspaceId);
  const signingIn = signIn.phase.kind === "starting" || signIn.phase.kind === "waiting";
  const shown = sendError ? { ok: false, detail: sendError } : lastResult;

  return (
    <View className="border-border bg-card mt-4 overflow-hidden rounded-lg border" testID="inference-proxy-card">
      <View className="px-4 py-3">
        <View className="flex-row items-center gap-2">
          <View className={`h-2.5 w-2.5 rounded-full ${DOT[panel.tone]}`} />
          <Text className="text-foreground flex-1 text-sm font-medium">Inference proxy</Text>
          <Text className="text-muted text-xs">{panel.statusLabel}</Text>
          {canAct ? (
            <Pressable
              onPress={() => send("test")}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="Test proxy connection"
              className="border-border ml-2 rounded-md border px-2 py-0.5 active:opacity-70"
              testID="proxy-action-test"
            >
              <Text className="text-accent text-xs font-semibold">{pending?.action === "test" ? "Testing…" : "Test"}</Text>
            </Pressable>
          ) : null}
        </View>
        <Text className="text-muted mt-1 pl-4.5 text-xs" numberOfLines={1}>
          {panel.origin}
          {panel.versionLabel ? ` · ${panel.versionLabel}` : ""}
          {panel.latencyLabel ? ` · ${panel.latencyLabel}` : ""} · checked {panel.checkedLabel}
        </Text>
        {panel.updateLabel || panel.inFlightLabel ? (
          <Text className="text-muted mt-1 pl-4.5 text-xs">
            {panel.inFlightLabel ?? ""}
            {panel.inFlightLabel && panel.updateLabel ? " · " : ""}
            {panel.updateLabel ? <Text className="text-warning">{panel.updateLabel}</Text> : null}
          </Text>
        ) : null}
        {panel.usageLabel ? <Text className="text-muted mt-1 pl-4.5 text-xs">{panel.usageLabel}</Text> : null}
        {canAct && panel.signInProviders.length > 0 ? (
          <View className="mt-2 flex-row flex-wrap items-center gap-2 pl-4.5">
            <Pressable
              onPress={() => setChoosingProvider((open) => !open)}
              disabled={signingIn}
              accessibilityRole="button"
              className="border-border rounded-md border px-2 py-1 active:opacity-70"
              testID="proxy-add-account"
            >
              <Text className="text-foreground text-xs font-semibold">{choosingProvider ? "Close" : "Add account"}</Text>
            </Pressable>
            {choosingProvider
              ? panel.signInProviders.map((option) => (
                  <Pressable
                    key={option.provider}
                    onPress={() => {
                      setChoosingProvider(false);
                      signIn.start({ provider: option.provider });
                    }}
                    accessibilityRole="button"
                    className="border-accent rounded-md border px-2 py-1 active:opacity-70"
                    testID={`proxy-add-account-${option.provider}`}
                  >
                    <Text className="text-accent text-xs font-semibold">{option.label}</Text>
                  </Pressable>
                ))
              : null}
          </View>
        ) : null}
      </View>

      {canAct ? <SignInSection signIn={signIn} /> : null}

      {panel.alerts.length > 0 ? (
        <View className="border-border border-t bg-amber-500/10 px-4 py-2" testID="inference-proxy-alerts">
          {panel.alerts.map((alert) => (
            <Text key={alert} className="text-warning text-xs leading-4">
              {alert}
            </Text>
          ))}
        </View>
      ) : null}

      {shown ? (
        <View className="border-border border-t px-4 py-2" testID="inference-proxy-result">
          <Text className={`text-xs leading-4 ${shown.ok ? "text-success" : "text-danger"}`}>
            {shown.ok ? "The proxy accepted the change." : "The proxy refused."}
            {shown.detail ? ` ${shown.detail}` : ""}
          </Text>
        </View>
      ) : null}

      {panel.accountsState === "unavailable" ? (
        <View className="border-border border-t px-4 py-3">
          <Text className="text-muted text-xs leading-4">Accounts not reported: {panel.accountsNote}.</Text>
        </View>
      ) : (
        panel.accounts.map((account) => {
          const href = onOpenAccount ? accountHref(account.provider, account.authIndex) : undefined;
          return (
            <View key={account.id} className="border-border border-t px-4 py-3" testID={`inference-proxy-account-${account.id}`}>
              <Pressable
                onPress={href && onOpenAccount ? () => onOpenAccount(href) : undefined}
                disabled={!href}
                accessibilityRole={href ? "link" : undefined}
                accessibilityLabel={href ? `Open ${account.providerLabel} account ${account.label}` : undefined}
                className="active:opacity-70"
              >
                <View className="flex-row items-center gap-2">
                  <View className={`h-2.5 w-2.5 rounded-full ${DOT[account.tone]}`} />
                  <Text className="text-foreground text-sm font-medium">{account.providerLabel}</Text>
                  <Text className="text-muted flex-1 text-xs" numberOfLines={1}>
                    {account.label}
                  </Text>
                  <Text className="text-muted text-xs">{account.statusLabel}</Text>
                  {href ? <Text className="text-muted text-xs">›</Text> : null}
                </View>
                <Text className="text-muted mt-1 pl-4.5 text-xs" numberOfLines={1}>
                  {account.requestsLabel}
                  {account.cooldownLabel ? ` · ${account.cooldownLabel}` : ""}
                  {account.detail ? ` · ${account.detail}` : ""}
                </Text>
              </Pressable>
              {canAct ? <ProxyAccountActions account={account} actions={actions} signIn={signIn} className="mt-2 pl-4.5" /> : null}
            </View>
          );
        })
      )}
    </View>
  );
}
