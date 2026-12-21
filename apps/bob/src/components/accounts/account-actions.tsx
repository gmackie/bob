"use client";

/**
 * The account page's own buttons (2026-12-20 plan, Phase 4), owner-only:
 * sign in again, verify, refresh, enable or disable, clear cooldowns, release
 * session bindings and remove (the Nodes page keeps quick versions of the
 * same), plus Codex reset credits, listed and redeemed by hand only behind a
 * typed confirmation.
 */

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { cn } from "@gmacko/core/ui";
import type { ProxyAccountWire, ProxyCreditObservationWire } from "@bob/ws";
import { canSignInProvider, providerLabel } from "@bob/ws";

import { promptRemove, SignInBox } from "~/components/nodes/proxy-panel";
import type { ProxySignInControls } from "~/components/nodes/use-proxy-sign-in";

import { Section } from "./account-sections";
import { BUTTON, Notice, PRIMARY } from "./controls-ui";
import { buildCreditHistory, buildResetCredits } from "@bob/ws/accounts";
import type { ProxyControls } from "./use-proxy-host";

// ---------------------------------------------------------------------------
// Account actions.
// ---------------------------------------------------------------------------

const IN_FLIGHT: Record<string, string> = { refresh: "Refreshing…", verify: "Verifying…", enable: "Enabling…", disable: "Disabling…", reset_cooldown: "Clearing…", remove: "Removing…" };

export function AccountActions({ live, controls, signIn, hasCooldowns }: { live: ProxyAccountWire; controls: ProxyControls; signIn: ProxySignInControls; hasCooldowns: boolean }) {
  const [released, setReleased] = useState<{ ok: boolean; text: string } | null>(null);
  const [releasing, setReleasing] = useState(false);
  const busy = Boolean(controls.pending);
  const signingIn = signIn.phase.kind !== "idle" && signIn.phase.kind !== "done";
  const button = (action: "refresh" | "verify" | "enable" | "disable" | "reset_cooldown" | "remove", label: string, extra?: string) => (
    <button
      type="button"
      className={cn(BUTTON, extra)}
      disabled={busy}
      data-testid={`account-action-${action}`}
      onClick={() => {
        if (action === "remove" && !promptRemove({ providerLabel: providerLabel(live.provider), label: live.label, provider: live.provider })) return;
        controls.act(action, live.id);
      }}
    >
      {controls.pending?.action === action ? IN_FLIGHT[action] : label}
    </button>
  );
  const disabled = live.status === "disabled";
  return (
    <Section title="Actions" testId="account-actions">
      <div className="flex flex-wrap gap-1.5">
        {canSignInProvider(live.provider) && live.ref?.authIndex ? (
          <button type="button" className={cn(BUTTON, "border-primary text-primary")} disabled={signingIn} onClick={() => signIn.start({ provider: live.provider, accountId: live.id })} data-testid="account-action-sign-in">
            Sign in again
          </button>
        ) : null}
        {!disabled ? button("verify", "Verify") : null}
        {!disabled ? button("refresh", "Refresh token") : null}
        {hasCooldowns && live.ref?.authIndex ? button("reset_cooldown", "Clear all cooldowns") : null}
        <button
          type="button"
          className={BUTTON}
          disabled={releasing}
          data-testid="account-action-release"
          onClick={async () => {
            setReleasing(true);
            const answer = await controls.manage("session_affinity_release", { accountId: live.id });
            setReleasing(false);
            const removed = answer.data?.kind === "session_affinity" ? answer.data.removed : null;
            setReleased(answer.ok ? { ok: true, text: removed === null ? "Released its session bindings." : `Released ${removed} session binding${removed === 1 ? "" : "s"}.` } : { ok: false, text: `The proxy refused: ${answer.detail ?? "no answer"}` });
          }}
        >
          {releasing ? "Releasing…" : "Release session bindings"}
        </button>
        {disabled ? button("enable", "Enable", "border-primary text-primary") : button("disable", "Disable")}
        {live.ref?.name ? button("remove", "Remove", "text-rose-700 dark:text-rose-300") : null}
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">Clearing cooldowns clears all of this account's cooldowns at once; the proxy has no per-model clear yet.</p>
      {signIn.phase.kind !== "idle" ? (
        <div className="mt-2 rounded-lg border border-border">
          <SignInBox signIn={signIn} />
        </div>
      ) : null}
      {controls.lastResult ? <Notice notice={{ ok: controls.lastResult.ok, text: controls.lastResult.ok ? "The proxy accepted it; the account updates on the next heartbeat." : `The proxy refused: ${controls.lastResult.detail ?? "no answer"}` }} /> : null}
      <Notice notice={released} />
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Codex reset credits.
// ---------------------------------------------------------------------------

export const REDEEM_CONFIRM = "redeem";

export function ResetCredits({ live, history, controls, now }: { live: ProxyAccountWire; history: readonly ProxyCreditObservationWire[]; controls: ProxyControls; now: Date }) {
  const [listing, setListing] = useState<{ available: number | null; credits: ReturnType<typeof buildResetCredits> } | null>(null);
  const [checking, setChecking] = useState(false);
  const [typed, setTyped] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  // After a redeem, every list on the page is stale (the poller's until its
  // next poll), so a second spend waits for a fresh check with Codex.
  const [spent, setSpent] = useState(false);
  const queryClient = useQueryClient();
  const recorded = buildCreditHistory(history, now);
  // A fresh answer from Codex decides on its own; the poller's record is only
  // a guess until someone checks.
  const known = listing ? (listing.available ?? 0) > 0 || listing.credits.some((c) => c.redeemable) : recorded.some((c) => c.usable);
  const usable = !spent && known;

  return (
    <Section title="Codex reset credits" testId="reset-credits" aside={<span className="text-xs text-muted-foreground">Redeemed by hand only; Bob never spends one on its own.</span>}>
      {recorded.length ? (
        <ul className="divide-y divide-border text-[12.5px]">
          {recorded.map((credit) => (
            <li key={credit.key} className="flex flex-wrap justify-between gap-2 py-1">
              <span className={credit.usable ? "font-medium" : "text-muted-foreground"}>{credit.status}</span>
              <span className="text-muted-foreground">
                {credit.expiresLabel} · {credit.observedLabel}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[12.5px] text-muted-foreground">The proxy host's poller has recorded no reset credits for this account.</p>
      )}
      {listing ? (
        <div className="mt-2 text-[12.5px]">
          <p className="font-medium">Codex says: {listing.available === null ? "unknown" : `${listing.available} available`}</p>
          <ul className="text-muted-foreground">
            {listing.credits.map((credit, i) => (
              <li key={`live-${i}`}>
                {credit.status} · {credit.expiresLabel}
                {credit.grantedLabel ? ` · ${credit.grantedLabel}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className={BUTTON}
          disabled={checking}
          onClick={async () => {
            setChecking(true);
            const answer = await controls.manage("reset_credits_list", { accountId: live.id });
            setChecking(false);
            if (answer.ok && answer.data?.kind === "reset_credits") {
              setListing({ available: answer.data.availableCount, credits: buildResetCredits(answer.data.credits, now) });
              setSpent(false);
            } else setNotice({ ok: false, text: `Could not list credits: ${answer.detail ?? "no answer"}` });
          }}
        >
          {checking ? "Asking Codex…" : "Check with Codex now"}
        </button>
        <label className="flex items-center gap-1.5 text-[12px]">
          Type <code className="font-mono">{REDEEM_CONFIRM}</code> to spend one:
          <input value={typed} onChange={(e) => setTyped(e.target.value)} className="w-24 rounded-md border border-border bg-background px-2 py-0.5 text-xs" aria-label="Confirm redeeming a reset credit" autoComplete="off" />
        </label>
        <button
          type="button"
          className={PRIMARY}
          disabled={!usable || redeeming || typed.trim().toLowerCase() !== REDEEM_CONFIRM}
          data-testid="reset-credit-redeem"
          onClick={async () => {
            setRedeeming(true);
            const answer = await controls.manage("reset_credit_redeem", { accountId: live.id });
            setRedeeming(false);
            setTyped("");
            if (answer.ok) {
              setSpent(true);
              setListing(null);
              void queryClient.invalidateQueries({ queryKey: ["proxyManage", "credit_history"] });
            }
            setNotice(answer.ok ? { ok: true, text: "Redeemed: Codex resets this account's rate limits. The meters move on the next poll." } : { ok: false, text: `Codex refused: ${answer.detail ?? "no answer"}` });
          }}
        >
          {redeeming ? "Redeeming…" : "Redeem one credit"}
        </button>
      </div>
      {spent ? (
        <p className="mt-1 text-[11px] text-muted-foreground">One credit was just spent; check with Codex before spending another.</p>
      ) : !usable ? (
        <p className="mt-1 text-[11px] text-muted-foreground">No usable credit is known; check with Codex first.</p>
      ) : null}
      <Notice notice={notice} />
    </Section>
  );
}
