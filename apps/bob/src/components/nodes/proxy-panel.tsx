"use client";

/**
 * The inference proxy, on the node page.
 *
 * Production inference goes through CLIProxyAPI; this is the first place in
 * Bob that shows it. Everything rendered here comes from the host snapshot
 * heartbeat via the shared @bob/ws view-model, so the phone shows the same
 * accounts in the same states.
 *
 * Actions go through proxyControl.set → gateway → the runner, which holds the
 * proxy's management key. The proxy's answer arrives asynchronously as a
 * proxy_control_result frame, followed by a fresh snapshot; `lastResult` is
 * that frame and `pending` is the request still in flight. With no `onAction`
 * the panel is read-only and renders no controls: a button that does nothing
 * is worse than none.
 *
 * Signing an account in uses `signIn` (proxyControl.signIn): its answers come
 * back to this page only, because they carry the provider's sign-in URL.
 */

import { useMemo, useState } from "react";
import Link from "next/link";

import { Badge } from "@gmacko/core/ui/badge";
import { cn } from "@gmacko/core/ui";
import type { HostSnapshotWire, ProviderUsageSeries, ProxyControlAction } from "@bob/ws";
import { buildProxyPanel, providerLabel, proxySignInInstructions, type ProxyTone } from "@bob/ws";

import { UsageSparkline } from "./usage-sparkline";
import type { ProxyLogsControls } from "./use-proxy-logs";
import type { ProxySignInControls } from "./use-proxy-sign-in";

const TONE_DOT: Record<ProxyTone, string> = {
  green: "bg-emerald-500",
  amber: "bg-amber-500",
  red: "bg-rose-500",
  grey: "bg-neutral-400",
};

const TONE_BADGE: Record<ProxyTone, string> = {
  green: "bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300",
  amber: "bg-amber-100 text-amber-900 dark:bg-amber-900/30 dark:text-amber-300",
  red: "bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300",
  grey: "bg-neutral-200 text-neutral-700 dark:bg-neutral-700 dark:text-neutral-300",
};

export interface ProxyActionRequest {
  action: ProxyControlAction;
  accountId?: string;
}

export interface ProxyPanelProps {
  snapshot: HostSnapshotWire | null;
  now?: Date;
  /** Present when the viewer may act (workspace owner, daemon online). */
  onAction?: (request: ProxyActionRequest) => void;
  /** The request in flight, if any; disables the controls meanwhile. */
  pending?: ProxyActionRequest | null;
  /** The proxy's answer to the last action. */
  lastResult?: { ok: boolean; detail?: string } | null;
  /** Present when the viewer may sign accounts in. */
  signIn?: ProxySignInControls;
  /** Present when the viewer may read the proxy's logs. */
  logs?: ProxyLogsControls;
  /** Hourly requests per provider for the last 24h, from the budget ledger. */
  usage?: readonly ProviderUsageSeries[];
  /** Asks before removing an account; injectable for tests. Defaults to a typed prompt. */
  confirmRemove?: (account: { providerLabel: string; label: string; provider: string }) => boolean;
}

const ACTION_BUTTON =
  "rounded-md border border-border px-2 py-0.5 text-xs font-medium hover:bg-muted disabled:opacity-50";

const IN_FLIGHT_LABELS: Partial<Record<ProxyControlAction, string>> = {
  refresh: "Refreshing…",
  disable: "Disabling…",
  enable: "Enabling…",
  verify: "Verifying…",
  reset_cooldown: "Clearing…",
  remove: "Removing…",
};

/** Removing deletes the credential from the proxy, so the operator types the provider name. */
export function promptRemove(account: { providerLabel: string; label: string; provider: string }): boolean {
  if (typeof window === "undefined") return false;
  const typed = window.prompt(
    `Remove ${account.providerLabel} account ${account.label} from the proxy? Its credential is deleted and runs stop using it. Type "${account.provider}" to confirm.`,
  );
  return typed?.trim().toLowerCase() === account.provider.toLowerCase();
}

export function SignInBox({ signIn }: { signIn: ProxySignInControls }) {
  const [redirect, setRedirect] = useState("");
  const { phase } = signIn;
  if (phase.kind === "idle") return null;
  const label = providerLabel(phase.provider);

  return (
    <div className="border-b border-border bg-muted/40 px-3 py-3 text-sm" role="dialog" aria-label={`${label} sign-in`} data-testid="proxy-sign-in">
      {phase.kind === "starting" ? <p>Starting {label} sign-in on the proxy…</p> : null}

      {phase.kind === "waiting" ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{proxySignInInstructions(phase.flow)}</p>
          <a
            href={phase.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block rounded-md border border-primary px-2 py-1 text-xs font-medium text-primary hover:bg-primary/10"
            data-testid="proxy-sign-in-open"
          >
            Open {label} sign-in page
          </a>
          {phase.flow === "redirect" ? (
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                signIn.submitRedirect(redirect);
                setRedirect("");
              }}
            >
              <input
                type="url"
                value={redirect}
                onChange={(event) => setRedirect(event.target.value)}
                placeholder="Paste the address the sign-in page ended on"
                className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-xs"
                aria-label="Address the sign-in page ended on"
                autoComplete="off"
              />
              <button type="submit" className={ACTION_BUTTON} disabled={phase.submitting || !redirect.trim()}>
                {phase.submitting ? "Sending…" : "Finish sign-in"}
              </button>
            </form>
          ) : null}
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">Waiting for the proxy to save the account…</span>
            <button type="button" className={cn(ACTION_BUTTON, "ml-auto")} onClick={signIn.cancel}>
              Cancel
            </button>
          </div>
          {phase.note ? (
            <p className="text-xs text-amber-800 dark:text-amber-300" role="status">
              {phase.note}
            </p>
          ) : null}
        </div>
      ) : null}

      {phase.kind === "done" ? (
        <div className="flex items-center gap-2">
          <p className={cn("text-xs", phase.ok ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300")} role="status">
            {phase.message}
          </p>
          <button type="button" className={cn(ACTION_BUTTON, "ml-auto")} onClick={signIn.dismiss}>
            Dismiss
          </button>
        </div>
      ) : null}
    </div>
  );
}

function LogsBox({ logs }: { logs: ProxyLogsControls }) {
  if (!logs.open) return null;
  return (
    <div className="border-b border-border px-3 py-2" data-testid="inference-proxy-logs">
      <div className="mb-1 flex items-center gap-2 text-xs text-muted-foreground">
        <span>Recent proxy log, redacted on the runner</span>
        {typeof logs.errorLogCount === "number" ? (
          <span>· {logs.errorLogCount} request error log{logs.errorLogCount === 1 ? "" : "s"} kept on the proxy host</span>
        ) : null}
        <button type="button" className={cn(ACTION_BUTTON, "ml-auto")} disabled={logs.loading} onClick={logs.refresh}>
          {logs.loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      {logs.error ? (
        <p className="text-xs text-red-700 dark:text-red-300" role="status">
          {logs.error}
        </p>
      ) : null}
      {logs.lines.length > 0 ? (
        <pre className="max-h-72 overflow-auto rounded bg-muted/50 p-2 font-mono text-[11px] leading-4">{logs.lines.join("\n")}</pre>
      ) : !logs.error && !logs.loading ? (
        <p className="text-xs text-muted-foreground">No log lines.</p>
      ) : null}
    </div>
  );
}

export function ProxyPanel({ snapshot, now, onAction, pending, lastResult, signIn, logs, usage, confirmRemove = promptRemove }: ProxyPanelProps) {
  const panel = useMemo(() => buildProxyPanel(snapshot, now), [snapshot, now]);
  if (!panel) return null;

  const busy = Boolean(pending);
  const signingIn = Boolean(signIn && signIn.phase.kind !== "idle" && signIn.phase.kind !== "done");
  const act = (request: ProxyActionRequest) => onAction?.(request);

  return (
    <section
      className="mt-4 rounded-md border border-border"
      data-testid="inference-proxy-panel"
      aria-label="Inference proxy"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-2">
        <span className={cn("inline-block size-2.5 rounded-full", TONE_DOT[panel.tone])} />
        <span className="font-medium">Inference proxy</span>
        <Badge className={cn("text-xs", TONE_BADGE[panel.tone])}>{panel.statusLabel}</Badge>
        <span className="font-mono text-xs text-muted-foreground">{panel.origin}</span>
        {panel.versionLabel ? (
          <span className="font-mono text-xs text-muted-foreground" data-testid="inference-proxy-version">
            {panel.versionLabel}
          </span>
        ) : null}
        {panel.updateLabel ? (
          <Badge className={cn("text-xs", TONE_BADGE.amber)} data-testid="inference-proxy-update">
            {panel.updateLabel}
          </Badge>
        ) : null}
        <span className="ml-auto text-xs text-muted-foreground">
          {panel.inFlightLabel ? `${panel.inFlightLabel} · ` : ""}
          {panel.latencyLabel ? `${panel.latencyLabel} · ` : ""}checked {panel.checkedLabel}
        </span>
        {signIn && panel.signInProviders.length > 0 ? (
          <select
            className={cn(ACTION_BUTTON, "bg-background")}
            value=""
            disabled={signingIn}
            aria-label="Add an account to the proxy"
            data-testid="proxy-add-account"
            onChange={(event) => {
              if (event.target.value) signIn.start({ provider: event.target.value });
            }}
          >
            <option value="">Add account…</option>
            {panel.signInProviders.map((option) => (
              <option key={option.provider} value={option.provider}>
                {option.label}
              </option>
            ))}
          </select>
        ) : null}
        {logs && panel.accountsState === "listed" ? (
          <button type="button" className={ACTION_BUTTON} data-testid="proxy-logs-toggle" onClick={logs.toggle}>
            {logs.open ? "Hide logs" : "Logs"}
          </button>
        ) : null}
        {onAction ? (
          <button
            type="button"
            className={ACTION_BUTTON}
            disabled={busy}
            data-testid="proxy-action-test"
            onClick={() => act({ action: "test" })}
          >
            {pending?.action === "test" ? "Testing…" : "Test connection"}
          </button>
        ) : null}
      </header>

      {signIn ? <SignInBox signIn={signIn} /> : null}
      {logs ? <LogsBox logs={logs} /> : null}

      {panel.alerts.length > 0 ? (
        <ul
          className="border-b border-border bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-900/20 dark:text-amber-200"
          data-testid="inference-proxy-alerts"
        >
          {panel.alerts.map((alert) => (
            <li key={alert}>{alert}</li>
          ))}
        </ul>
      ) : null}

      {lastResult ? (
        <p
          className={cn(
            "border-b border-border px-3 py-2 text-xs",
            lastResult.ok ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300",
          )}
          data-testid="inference-proxy-result"
          role="status"
        >
          {lastResult.ok ? "The proxy accepted the change." : "The proxy refused:"}
          {lastResult.detail ? ` ${lastResult.detail}` : ""}
        </p>
      ) : null}

      {panel.accountsState === "unavailable" ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">
          Accounts not reported: {panel.accountsNote}. Set{" "}
          <code className="font-mono">CLIPROXY_MANAGEMENT_KEY</code> on the runner to list them here.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-2 px-3 py-2">
            {panel.providers.map((provider) => {
              const series = usage?.find((s) => s.provider === provider.provider);
              return (
              <span
                key={provider.provider}
                className="inline-flex items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-xs"
                data-testid={`inference-proxy-provider-${provider.provider}`}
              >
                <span className={cn("inline-block size-2 rounded-full", TONE_DOT[provider.tone])} />
                <span className="font-medium">{provider.label}</span>
                <span className="text-muted-foreground">{provider.summary}</span>
                {series && series.total > 0 ? <UsageSparkline series={series} /> : null}
                {provider.models.length > 0 ? (
                  <span className="text-muted-foreground" title={provider.models.join(", ")}>
                    · {provider.models.length} model{provider.models.length === 1 ? "" : "s"}
                  </span>
                ) : null}
              </span>
              );
            })}
            {panel.usageLabel ? (
              <span className="ml-auto self-center text-xs text-muted-foreground">{panel.usageLabel}</span>
            ) : null}
          </div>

          <table className="w-full text-sm">
            <tbody className="divide-y divide-border">
              {panel.accounts.map((account) => {
                const inFlight = pending?.accountId === account.id ? pending.action : null;
                const button = (action: ProxyControlAction, label: string, extra?: string) => (
                  <button
                    type="button"
                    className={cn(ACTION_BUTTON, extra)}
                    disabled={busy}
                    data-testid={`proxy-action-${action}-${account.id}`}
                    onClick={() => {
                      if (action === "remove" && !confirmRemove(account)) return;
                      act({ action, accountId: account.id });
                    }}
                  >
                    {inFlight === action ? (IN_FLIGHT_LABELS[action] ?? label) : label}
                  </button>
                );
                return (
                  <tr key={account.id} data-testid={`inference-proxy-account-${account.id}`}>
                    <td className="px-3 py-2">
                      <span className="font-medium">{account.providerLabel}</span>
                      {account.authIndex ? (
                        <Link
                          href={`/providers/${encodeURIComponent(account.provider)}/accounts/${encodeURIComponent(account.authIndex)}`}
                          className="ml-2 font-mono text-xs text-muted-foreground hover:text-primary hover:underline"
                          data-testid={`proxy-account-link-${account.authIndex}`}
                          title="Open the account page: quota history, usage, routing and every control"
                        >
                          {account.label}
                        </Link>
                      ) : (
                        <span className="ml-2 font-mono text-xs text-muted-foreground">{account.label}</span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <Badge className={cn("text-xs", TONE_BADGE[account.tone])}>{account.statusLabel}</Badge>
                      {account.cooldownLabel ? (
                        <span className="ml-2 text-xs text-amber-700 dark:text-amber-300">{account.cooldownLabel}</span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-xs text-muted-foreground">
                      {account.requestsLabel}
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">{account.detail ?? ""}</td>
                    {onAction || signIn ? (
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex flex-wrap justify-end gap-1.5">
                          {signIn && account.canSignInAgain ? (
                            <button
                              type="button"
                              className={cn(ACTION_BUTTON, "border-primary text-primary")}
                              disabled={signingIn}
                              data-testid={`proxy-action-sign-in-${account.id}`}
                              onClick={() => signIn.start({ provider: account.provider, accountId: account.id })}
                            >
                              Sign in again
                            </button>
                          ) : null}
                          {onAction ? (
                            <>
                              {account.canRefresh ? button("refresh", "Refresh") : null}
                              {account.canVerify ? button("verify", "Verify") : null}
                              {account.canResetCooldown ? button("reset_cooldown", "Clear cooldown") : null}
                              {account.canDisable ? button("disable", "Disable") : null}
                              {account.canEnable ? button("enable", "Enable", "border-primary text-primary") : null}
                              {account.canRemove ? button("remove", "Remove", "text-red-700 dark:text-red-300") : null}
                            </>
                          ) : null}
                        </div>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
