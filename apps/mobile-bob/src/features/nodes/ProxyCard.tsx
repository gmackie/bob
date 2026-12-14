import { useState } from "react";
import { Alert, Linking, Pressable, Text, TextInput, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import type { HostSnapshotWire, ProxyControlAction, ProxyTone } from "@bob/ws";
import { buildProxyPanel, providerLabel, proxySignInInstructions } from "@bob/ws";

import { rpc } from "~/utils/api";

import { useProxySignIn, type ProxySignInControls } from "./use-proxy-sign-in";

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

const ACTION_LABELS: Record<ProxyControlAction, string> = {
  refresh: "Refresh",
  enable: "Enable",
  disable: "Disable",
  test: "Test",
  verify: "Verify",
  reset_cooldown: "Clear cooldown",
  remove: "Remove",
};

const IN_FLIGHT_LABELS: Partial<Record<ProxyControlAction, string>> = {
  refresh: "Refreshing…",
  enable: "Enabling…",
  disable: "Disabling…",
  verify: "Verifying…",
  reset_cooldown: "Clearing…",
  remove: "Removing…",
};

const CONFIRM_TEXT: Partial<Record<ProxyControlAction, string>> = {
  enable: "The proxy will start serving runs from this account again.",
  disable: "The proxy will stop serving runs from this account until it is enabled again.",
  remove: "The proxy deletes this account's credential. Runs stop using it until it is signed in again.",
};

function SignInSection({ signIn }: { signIn: ProxySignInControls }) {
  const [redirect, setRedirect] = useState("");
  const { phase } = signIn;
  if (phase.kind === "idle") return null;
  const label = providerLabel(phase.provider);

  return (
    <View className="border-border border-t bg-amber-500/5 px-4 py-3" testID="proxy-sign-in">
      {phase.kind === "starting" ? <Text className="text-foreground text-xs">Starting {label} sign-in on the proxy…</Text> : null}

      {phase.kind === "waiting" ? (
        <View className="gap-2">
          <Text className="text-muted text-xs leading-4">{proxySignInInstructions(phase.flow)}</Text>
          <Pressable
            onPress={() => void Linking.openURL(phase.url)}
            accessibilityRole="link"
            className="border-accent self-start rounded-md border px-3 py-1.5 active:opacity-70"
            testID="proxy-sign-in-open"
          >
            <Text className="text-accent text-xs font-semibold">Open {label} sign-in page</Text>
          </Pressable>
          {phase.flow === "redirect" ? (
            <View className="flex-row items-center gap-2">
              <TextInput
                value={redirect}
                onChangeText={setRedirect}
                placeholder="Paste the address the sign-in page ended on"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                accessibilityLabel="Address the sign-in page ended on"
                className="border-border text-foreground flex-1 rounded-md border px-2 py-1.5 font-mono text-xs"
                testID="proxy-sign-in-redirect"
              />
              <Pressable
                onPress={() => {
                  signIn.submitRedirect(redirect);
                  setRedirect("");
                }}
                disabled={phase.submitting || !redirect.trim()}
                accessibilityRole="button"
                className="border-border rounded-md border px-2 py-1.5 active:opacity-70"
              >
                <Text className="text-foreground text-xs font-semibold">{phase.submitting ? "Sending…" : "Finish"}</Text>
              </Pressable>
            </View>
          ) : null}
          <View className="flex-row items-center">
            <Text className="text-muted flex-1 text-xs">Waiting for the proxy to save the account…</Text>
            <Pressable onPress={signIn.cancel} accessibilityRole="button" className="px-2 py-1 active:opacity-70">
              <Text className="text-foreground text-xs font-semibold">Cancel</Text>
            </Pressable>
          </View>
          {phase.note ? <Text className="text-warning text-xs leading-4">{phase.note}</Text> : null}
        </View>
      ) : null}

      {phase.kind === "done" ? (
        <View className="flex-row items-center gap-2">
          <Text className={`flex-1 text-xs leading-4 ${phase.ok ? "text-success" : "text-danger"}`}>{phase.message}</Text>
          <Pressable onPress={signIn.dismiss} accessibilityRole="button" className="px-2 py-1 active:opacity-70">
            <Text className="text-foreground text-xs font-semibold">Dismiss</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

export function ProxyCard({
  snapshot,
  workspaceId,
  lastResult,
  now,
}: {
  snapshot: HostSnapshotWire | null;
  /** Present when the viewer may act; without it the card is read-only. */
  workspaceId?: string | null;
  lastResult?: { ok: boolean; detail?: string } | null;
  now?: Date;
}) {
  const panel = buildProxyPanel(snapshot, now);
  const [pending, setPending] = useState<{ action: ProxyControlAction; accountId?: string } | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [choosingProvider, setChoosingProvider] = useState(false);
  const mutation = useMutation(rpc("proxyControl.set").mutationOptions({}));
  const signIn = useProxySignIn(workspaceId);

  if (!panel) return null;

  const canAct = Boolean(workspaceId);
  const busy = pending !== null && mutation.isPending;
  const signingIn = signIn.phase.kind === "starting" || signIn.phase.kind === "waiting";
  const shown = sendError ? { ok: false, detail: sendError } : lastResult;

  const send = (action: ProxyControlAction, accountId?: string) => {
    if (!workspaceId) return;
    setPending({ action, accountId });
    setSendError(null);
    mutation.mutate(
      {
        workspaceId,
        requestId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        action,
        ...(accountId ? { accountId } : {}),
      },
      {
        onError: (error) => setSendError(error.message),
        onSettled: () => setPending(null),
      },
    );
  };

  const confirmThen = (action: ProxyControlAction, accountLabel: string, accountId: string) => {
    Alert.alert(`${ACTION_LABELS[action]} ${accountLabel}?`, CONFIRM_TEXT[action] ?? "", [
      { text: "Cancel", style: "cancel" },
      {
        text: ACTION_LABELS[action],
        style: action === "disable" || action === "remove" ? "destructive" : "default",
        onPress: () => send(action, accountId),
      },
    ]);
  };

  const actionButton = (action: ProxyControlAction, accountId: string, accountLabel: string, inFlight: ProxyControlAction | null) => {
    const confirm = action in CONFIRM_TEXT;
    return (
      <Pressable
        key={action}
        onPress={() => (confirm ? confirmThen(action, accountLabel, accountId) : send(action, accountId))}
        disabled={busy}
        accessibilityRole="button"
        className={`rounded-md border px-2 py-1 active:opacity-70 ${action === "enable" ? "border-accent" : "border-border"}`}
        testID={`proxy-action-${action}-${accountId}`}
      >
        <Text
          className={`text-xs font-semibold ${action === "enable" ? "text-accent" : action === "remove" ? "text-danger" : "text-foreground"}`}
        >
          {inFlight === action ? (IN_FLIGHT_LABELS[action] ?? ACTION_LABELS[action]) : ACTION_LABELS[action]}
        </Text>
      </Pressable>
    );
  };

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
          const inFlight = pending?.accountId === account.id ? pending.action : null;
          return (
            <View key={account.id} className="border-border border-t px-4 py-3" testID={`inference-proxy-account-${account.id}`}>
              <View className="flex-row items-center gap-2">
                <View className={`h-2.5 w-2.5 rounded-full ${DOT[account.tone]}`} />
                <Text className="text-foreground text-sm font-medium">{account.providerLabel}</Text>
                <Text className="text-muted flex-1 text-xs" numberOfLines={1}>
                  {account.label}
                </Text>
                <Text className="text-muted text-xs">{account.statusLabel}</Text>
              </View>
              <Text className="text-muted mt-1 pl-4.5 text-xs" numberOfLines={1}>
                {account.requestsLabel}
                {account.cooldownLabel ? ` · ${account.cooldownLabel}` : ""}
                {account.detail ? ` · ${account.detail}` : ""}
              </Text>
              {canAct ? (
                <View className="mt-2 flex-row flex-wrap gap-2 pl-4.5">
                  {account.canSignInAgain ? (
                    <Pressable
                      onPress={() => signIn.start({ provider: account.provider, accountId: account.id })}
                      disabled={signingIn}
                      accessibilityRole="button"
                      className="border-accent rounded-md border px-2 py-1 active:opacity-70"
                      testID={`proxy-action-sign-in-${account.id}`}
                    >
                      <Text className="text-accent text-xs font-semibold">Sign in again</Text>
                    </Pressable>
                  ) : null}
                  {account.canRefresh ? actionButton("refresh", account.id, account.label, inFlight) : null}
                  {account.canVerify ? actionButton("verify", account.id, account.label, inFlight) : null}
                  {account.canResetCooldown ? actionButton("reset_cooldown", account.id, account.label, inFlight) : null}
                  {account.canDisable ? actionButton("disable", account.id, account.label, inFlight) : null}
                  {account.canEnable ? actionButton("enable", account.id, account.label, inFlight) : null}
                  {account.canRemove ? actionButton("remove", account.id, account.label, inFlight) : null}
                </View>
              ) : null}
            </View>
          );
        })
      )}
    </View>
  );
}
