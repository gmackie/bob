import { useState } from "react";
import { Alert, Linking, Pressable, Text, TextInput, View } from "react-native";
import type { ProxyControlAction, ProxyPanelAccount } from "@bob/ws";
import { providerLabel, proxySignInInstructions } from "@bob/ws";

import type { ProxyActions } from "./use-proxy-actions";
import type { ProxySignInControls } from "./use-proxy-sign-in";

/**
 * The proxy's sign-in and repair actions for one account, on the phone: sign
 * in again, refresh, verify, clear cooldown, disable or enable, and remove.
 * The Nodes card and the account screen both render these, so an account
 * offers the same buttons wherever it is opened. Enable, disable and remove
 * ask first: enabling spends the owner's subscription, removing deletes a
 * credential, and a thumb slips.
 */

export const ACTION_LABELS: Record<ProxyControlAction, string> = {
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

export function SignInSection({ signIn }: { signIn: ProxySignInControls }) {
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

export function ProxyAccountActions({
  account,
  actions,
  signIn,
  omit = [],
  className = "",
}: {
  account: ProxyPanelAccount;
  actions: ProxyActions;
  signIn: ProxySignInControls;
  /** Actions the host screen offers elsewhere. */
  omit?: readonly ProxyControlAction[];
  className?: string;
}) {
  const signingIn = signIn.phase.kind === "starting" || signIn.phase.kind === "waiting";
  const inFlight = actions.pending?.accountId === account.id ? actions.pending.action : null;

  const confirmThen = (action: ProxyControlAction) => {
    Alert.alert(`${ACTION_LABELS[action]} ${account.label}?`, CONFIRM_TEXT[action] ?? "", [
      { text: "Cancel", style: "cancel" },
      {
        text: ACTION_LABELS[action],
        style: action === "disable" || action === "remove" ? "destructive" : "default",
        onPress: () => actions.send(action, account.id),
      },
    ]);
  };

  const actionButton = (action: ProxyControlAction) => {
    if (omit.includes(action)) return null;
    const confirm = action in CONFIRM_TEXT;
    return (
      <Pressable
        key={action}
        onPress={() => (confirm ? confirmThen(action) : actions.send(action, account.id))}
        disabled={actions.busy}
        accessibilityRole="button"
        className={`rounded-md border px-2 py-1 active:opacity-70 ${action === "enable" ? "border-accent" : "border-border"}`}
        testID={`proxy-action-${action}-${account.id}`}
      >
        <Text className={`text-xs font-semibold ${action === "enable" ? "text-accent" : action === "remove" ? "text-danger" : "text-foreground"}`}>
          {inFlight === action ? (IN_FLIGHT_LABELS[action] ?? ACTION_LABELS[action]) : ACTION_LABELS[action]}
        </Text>
      </Pressable>
    );
  };

  return (
    <View className={`flex-row flex-wrap gap-2 ${className}`}>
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
      {account.canRefresh ? actionButton("refresh") : null}
      {account.canVerify ? actionButton("verify") : null}
      {account.canResetCooldown ? actionButton("reset_cooldown") : null}
      {account.canDisable ? actionButton("disable") : null}
      {account.canEnable ? actionButton("enable") : null}
      {account.canRemove ? actionButton("remove") : null}
    </View>
  );
}
