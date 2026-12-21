import { useMemo, useState } from "react";
import { Alert, Text, TextInput, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import type { BudgetPolicy, ProxyAccountWire, ProxyClientPoolsWire, ProxyCreditObservationWire, ProxyCredentialFieldsPatch } from "@bob/ws";
import {
  buildCreditHistory,
  buildPoolGrid,
  buildResetCredits,
  governorFollowsPool,
  isReadOnly,
  patchConfirmed,
  poolFollowsGovernor,
} from "@bob/ws/accounts";
import type { CallerKey, PoolAccount } from "@bob/ws/accounts";

import { colors } from "~/lib/colors";

import { priorityWeightDraft, priorityWeightPatch, redeemGate, REDEEM_PHRASE } from "./account-controls-model";
import type { CreditListing } from "./account-controls-model";
import { Muted, Notice, Section, SmallButton, SwitchRow } from "./AccountsUi";
import { accountDrift, accountPoolToggles, planPoolToggle } from "./pool-controls-model";
import { savePoolPlan, writePools } from "./pool-save";
import type { Manage, PoolsDocState } from "./pool-save";

/**
 * The account screen's owner controls (2026-12-20 plan, Phase 5). Rendered
 * only for owners whose heartbeat lists the account; every write goes through
 * the same RPCs as the web (proxyControl.manage, budget.setPolicy) and the
 * same rules (@bob/ws/accounts). Proxy-wide strategy and session affinity
 * stay on the web.
 */

type NoticeState = { ok: boolean; text: string } | null;

// ---------------------------------------------------------------------------
// Who may use this account.
// ---------------------------------------------------------------------------

export function PoolSwitches({
  account,
  accounts,
  pools,
  callers,
  policy,
  savePolicy,
  manage,
  onDocument,
  onReload,
}: {
  account: PoolAccount;
  accounts: readonly PoolAccount[];
  pools: PoolsDocState | null;
  callers: { bob: string[]; server: string[] } | undefined;
  policy: BudgetPolicy | undefined;
  savePolicy: (policy: BudgetPolicy, note: string) => Promise<void>;
  manage: Manage;
  /** Store the proxy's pools after a save or a 412. */
  onDocument: (doc: ProxyClientPoolsWire, etag: string | null) => void;
  /** Re-read the pools: they changed and the proxy did not say how. */
  onReload: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<NoticeState>(null);
  const grid = useMemo(() => (pools ? buildPoolGrid(pools.doc, callers) : null), [pools, callers]);
  const toggles = accountPoolToggles(grid, policy, account);
  const drift = accountDrift(grid, policy, account);
  const nameOf = (idx: string) => accounts.find((a) => a.authIndex === idx)?.name ?? `account ${idx.slice(0, 8)}`;

  const run = async (save: () => Promise<{ ok: boolean; text: string; next?: PoolsDocState; reload?: boolean }>) => {
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await save();
      if (outcome.next) onDocument(outcome.next.doc, outcome.next.etag);
      else if (outcome.reload) onReload();
      setNotice({ ok: outcome.ok, text: outcome.text });
    } finally {
      setBusy(false);
    }
  };

  const flip = (caller: CallerKey, allowed: boolean) => {
    const plan = planPoolToggle({ grid, policy, caller, account, allowed, accounts });
    if (plan.blocked) {
      setNotice({ ok: false, text: plan.blocked });
      return;
    }
    if (plan.noop) {
      setNotice({ ok: true, text: "Nothing to change: this already matches." });
      return;
    }
    const save = () =>
      run(() =>
        savePoolPlan({
          manage,
          savePolicy,
          pools,
          plan,
          note: `${allowed ? "on" : "off"} for ${caller === "bob" ? "Bob" : caller === "server" ? "Bob server-side" : "everyone else"}: ${account.name}`,
          accountName: nameOf,
          done: caller === "bob" ? (allowed ? "Bob may use this account again." : "Bob no longer uses this account.") : "Saved. The proxy applies the pools to the next request.",
        }),
      );
    // The web's preview before a save: what the pool becomes, with its warnings.
    Alert.alert(plan.title, plan.lines.join("\n\n") || "Nothing else changes.", [
      { text: "Cancel", style: "cancel" },
      { text: plan.warnings.length ? "Save anyway" : allowed ? "Allow" : "Stop", style: allowed && !plan.warnings.length ? "default" : "destructive", onPress: () => void save() },
    ]);
  };

  return (
    <Section title="Who may use this account" aside="the proxy's client pools" testID="account-pools">
      <Muted>Bob runs is one switch over the governor and Bob's pool: off, the governor gives it no runs and the proxy stops sending Bob's requests to it.</Muted>
      <View className="mt-2">
        {toggles.map((toggle) => (
          <SwitchRow
            key={toggle.caller}
            label={toggle.label}
            value={toggle.allowed}
            note={toggle.note}
            disabled={busy || toggle.readOnly}
            onChange={(next) => flip(toggle.caller, next)}
            testID={`pool-switch-${toggle.caller}`}
          />
        ))}
      </View>
      {drift && grid && policy ? (
        <View className="mt-2 rounded-lg border p-2.5" style={{ borderColor: colors.warning }} testID="account-drift">
          <Text className="text-xs leading-4" style={{ color: colors.warning }}>
            {drift.text}. This usually means the pool was edited in the proxy's own UI.
          </Text>
          <View className="mt-2 flex-row flex-wrap gap-2">
            <SmallButton
              label="Governor follows the pool"
              disabled={busy}
              onPress={() =>
                void run(async () => {
                  const next = governorFollowsPool(policy, grid, [account]);
                  if (!next) return { ok: true, text: "They already agree." };
                  try {
                    await savePolicy(next, `governor follows Bob's pool: ${account.name}`);
                    return { ok: true, text: "The governor now matches Bob's pool for this account." };
                  } catch (error) {
                    return { ok: false, text: `The governor did not change: ${error instanceof Error ? error.message : "no answer"}` };
                  }
                })
              }
            />
            <SmallButton
              label="Pool follows the governor"
              disabled={busy || isReadOnly(grid, "bob") || !pools}
              onPress={() =>
                void run(async () => {
                  const next = poolFollowsGovernor(grid, policy, accounts, [account]);
                  if (!next || !pools) return { ok: true, text: "They already agree." };
                  const outcome = await writePools(manage, pools, next, nameOf);
                  return outcome.ok ? { ...outcome, text: "Bob's pool now matches the governor for this account." } : outcome;
                })
              }
            />
          </View>
        </View>
      ) : null}
      <Notice notice={notice} />
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Priority and weight, and clearing cooldowns.
// ---------------------------------------------------------------------------

export function PriorityWeight({ live, manage }: { live: ProxyAccountWire; manage: Manage }) {
  const base = priorityWeightDraft(live.routing);
  const baseKey = JSON.stringify(base);
  const [draft, setDraft] = useState(base);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<NoticeState>(null);
  const [saved, setSaved] = useState<ProxyCredentialFieldsPatch | null>(null);
  // A heartbeat with new values resets the draft; heartbeats bring a new
  // object every time, so this keys on the content (React's
  // adjust-state-on-prop-change pattern, not an effect).
  const [seenKey, setSeenKey] = useState(baseKey);
  if (seenKey !== baseKey) {
    setSeenKey(baseKey);
    setDraft(base);
  }

  const { patch, changes, errors } = priorityWeightPatch(live.routing, draft);
  const confirmed = saved ? patchConfirmed(live.routing, saved) : false;

  const field = (key: "priority" | "weight", label: string, hint: string) => (
    <View className="flex-1">
      <Text className="text-foreground text-xs font-medium">{label}</Text>
      <TextInput
        value={draft[key]}
        onChangeText={(text) => setDraft((d) => ({ ...d, [key]: text }))}
        placeholder="unset"
        placeholderTextColor={colors.muted}
        keyboardType="numbers-and-punctuation"
        autoCorrect={false}
        accessibilityLabel={label}
        className="border-border text-foreground mt-1 rounded-md border px-2 py-1.5 font-mono text-xs"
        testID={`routing-${key}`}
      />
      <Text className="text-muted mt-1 text-[11px]">{hint}</Text>
    </View>
  );

  return (
    <Section title="Routing" aside="how the proxy picks this account" testID="account-routing">
      <View className="flex-row gap-3">
        {field("priority", "Priority", "Higher is tried first.")}
        {field("weight", "Weight", "Share of turns under the weighted strategy.")}
      </View>
      {changes.map((change) => (
        <Text key={change.field} className="text-foreground mt-2 text-xs">
          {change.label}: <Text className="text-muted">{change.from}</Text> → <Text style={{ color: colors.primary }}>{change.to}</Text>
        </Text>
      ))}
      {errors.map((error) => (
        <Text key={error} className="mt-1 text-xs" style={{ color: colors.danger }}>
          {error}
        </Text>
      ))}
      <View className="mt-3 flex-row gap-2">
        <SmallButton label="Discard" disabled={!changes.length || saving} onPress={() => setDraft(base)} />
        <SmallButton
          label={saving ? "Saving…" : "Save routing"}
          tone="primary"
          disabled={!patch || saving}
          testID="routing-save"
          onPress={async () => {
            if (!patch) return;
            setSaving(true);
            const answer = await manage("credential_fields_set", { accountId: live.id, params: { fields: patch } });
            setSaving(false);
            if (answer.ok) {
              setSaved(patch);
              setNotice({ ok: true, text: "Sent. The values are read back from the proxy's next heartbeat." });
            } else setNotice({ ok: false, text: `The proxy refused: ${answer.detail ?? "no answer"}` });
          }}
        />
      </View>
      <Notice notice={notice} />
      {saved ? <Muted>{confirmed ? "Confirmed: the proxy reports the new values." : "Waiting for the proxy to report the new values…"}</Muted> : null}
      <Muted>Strategy and session affinity apply to every account, so they are changed on the web.</Muted>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Codex reset credits.
// ---------------------------------------------------------------------------

export function ResetCredits({ live, history, manage, now }: { live: ProxyAccountWire; history: readonly ProxyCreditObservationWire[]; manage: Manage; now: Date }) {
  const queryClient = useQueryClient();
  const [listing, setListing] = useState<CreditListing | null>(null);
  const [checking, setChecking] = useState(false);
  const [typed, setTyped] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [notice, setNotice] = useState<NoticeState>(null);
  // After a redeem every list is stale (the poller's until its next poll), so
  // Redeem stays shut until Codex is checked again.
  const [spent, setSpent] = useState(false);
  const recorded = buildCreditHistory(history, now);
  const gate = redeemGate({ recorded, listing, spent, typed, busy: redeeming });

  const redeem = async () => {
    if (!gate.canRedeem) return;
    setRedeeming(true);
    const answer = await manage("reset_credit_redeem", { accountId: live.id });
    setRedeeming(false);
    setTyped("");
    if (answer.ok) {
      setSpent(true);
      setListing(null);
      void queryClient.invalidateQueries({ queryKey: ["proxyManage", "credit_history"] });
    }
    setNotice(answer.ok ? { ok: true, text: "Redeemed: Codex resets this account's rate limits. The meters move on the next poll." } : { ok: false, text: `Codex refused: ${answer.detail ?? "no answer"}` });
  };

  return (
    <Section title="Codex reset credits" testID="reset-credits">
      <Muted>Redeemed by hand only; Bob never spends one on its own.</Muted>
      {recorded.length ? (
        recorded.map((credit) => (
          <View key={credit.key} className="border-border flex-row flex-wrap justify-between gap-2 border-t py-1.5">
            <Text className="text-xs" style={{ color: credit.usable ? colors.foreground : colors.muted }}>
              {credit.status}
            </Text>
            <Text className="text-muted text-xs">
              {credit.expiresLabel} · {credit.observedLabel}
            </Text>
          </View>
        ))
      ) : (
        <Muted>The proxy host's poller has recorded no reset credits for this account.</Muted>
      )}
      {listing ? (
        <View className="mt-2">
          <Text className="text-foreground text-xs font-medium">Codex says: {listing.available === null ? "unknown" : `${listing.available} available`}</Text>
          {listing.credits.map((credit, i) => (
            <Text key={`live-${i}`} className="text-muted text-xs">
              {credit.status} · {credit.expiresLabel}
              {credit.grantedLabel ? ` · ${credit.grantedLabel}` : ""}
            </Text>
          ))}
        </View>
      ) : null}
      <View className="mt-3 flex-row flex-wrap items-center gap-2">
        <SmallButton
          label={checking ? "Asking Codex…" : "Check with Codex now"}
          disabled={checking}
          onPress={async () => {
            setChecking(true);
            const answer = await manage("reset_credits_list", { accountId: live.id });
            setChecking(false);
            if (answer.ok && answer.data?.kind === "reset_credits") {
              setListing({ available: answer.data.availableCount, credits: buildResetCredits(answer.data.credits, now) });
              setSpent(false);
            } else setNotice({ ok: false, text: `Could not list credits: ${answer.detail ?? "no answer"}` });
          }}
        />
      </View>
      <View className="mt-3">
        <Text className="text-foreground text-xs">
          Type <Text className="font-mono">{REDEEM_PHRASE}</Text> to spend one credit:
        </Text>
        <View className="mt-1 flex-row items-center gap-2">
          <TextInput
            value={typed}
            onChangeText={setTyped}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            accessibilityLabel="Confirm redeeming a reset credit"
            className="border-border text-foreground w-28 rounded-md border px-2 py-1.5 text-xs"
            testID="reset-credit-confirm"
          />
          <SmallButton label={redeeming ? "Redeeming…" : "Redeem one credit"} tone="danger" disabled={!gate.canRedeem} onPress={() => void redeem()} testID="reset-credit-redeem" />
        </View>
      </View>
      {gate.hint ? <Muted>{gate.hint}</Muted> : null}
      <Notice notice={notice} />
    </Section>
  );
}
