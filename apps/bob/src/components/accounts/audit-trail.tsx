"use client";

/**
 * The audit trail (2026-12-20 plan, Phase 4): who changed what on which
 * account, from account events and budget policy changes, each with a
 * one-click revert to the value before where the log recorded it. Reverts go
 * through the same relay and policy write as the original change, so they are
 * audited in turn.
 */

import { useState } from "react";

import { cn } from "@gmacko/core/ui";
import type { BudgetPolicy } from "@bob/ws";

import { policyRevert, type AuditEntry, type RevertAction } from "@bob/ws/accounts";
import type { ProxyControls } from "./use-proxy-host";

export type Reverter = (action: RevertAction) => Promise<{ ok: boolean; detail?: string }>;

/** Runs one revert: a routing-field patch, an enable/disable, a routing setting, or a policy change. */
export function makeReverter(controls: ProxyControls, policy: BudgetPolicy | undefined, savePolicy: ((policy: BudgetPolicy, note: string) => Promise<void>) | undefined): Reverter {
  return async (action) => {
    switch (action.kind) {
      case "fields": {
        const answer = await controls.manage("credential_fields_set", { accountId: action.accountId, params: { fields: action.fields } });
        return { ok: answer.ok, ...(answer.detail ? { detail: answer.detail } : {}) };
      }
      case "control":
        controls.act(action.action, action.accountId);
        return { ok: true, detail: "Sent; the account updates on the next heartbeat." };
      case "routing": {
        const read = await controls.manage("routing_get");
        if (!read.ok || !read.etag) return { ok: false, detail: read.detail ?? "Could not read the proxy's routing settings" };
        const answer = await controls.manage("routing_set", { params: { routing: action.change, etag: read.etag } });
        return { ok: answer.ok, ...(answer.detail ? { detail: answer.detail } : {}) };
      }
      case "policy": {
        if (!policy || !savePolicy) return { ok: false, detail: "The budget policy did not load" };
        await savePolicy(policyRevert(policy, action), "revert from the audit trail");
        return { ok: true };
      }
    }
  };
}

export function AuditTrail({ entries, revert, canRevert, title = "Audit trail", empty = "No changes recorded yet." }: { entries: readonly AuditEntry[]; revert?: Reverter; canRevert: boolean; title?: string; empty?: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, { ok: boolean; detail?: string }>>({});
  return (
    <section aria-labelledby="audit-title" className="rounded-2xl border border-border bg-card p-4 shadow-sm" data-testid="audit-trail">
      <h2 id="audit-title" className="mb-2 font-display text-base font-semibold">
        {title}
      </h2>
      {entries.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ol className="max-h-[480px] divide-y divide-border overflow-y-auto">
          {entries.map((entry) => {
            const result = results[entry.id];
            return (
              <li key={entry.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2 text-[12.5px]">
                <span className="w-24 shrink-0 font-mono text-[11px] text-muted-foreground" title={entry.at}>
                  {entry.agoLabel}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={cn("font-medium", entry.failed && "text-rose-700 dark:text-rose-300")}>{entry.what}</span>
                  <span className="text-muted-foreground"> · {entry.target} · by {entry.who}</span>
                  {entry.detail ? <span className="block text-[11.5px] text-muted-foreground">{entry.detail}</span> : null}
                  {result ? (
                    <span className={cn("block text-[11.5px]", result.ok ? "text-emerald-700 dark:text-emerald-300" : "text-rose-700 dark:text-rose-300")} role="status">
                      {result.ok ? (result.detail ?? "Reverted.") : `Revert failed: ${result.detail ?? "no answer"}`}
                    </span>
                  ) : null}
                </span>
                {canRevert && revert && entry.revert ? (
                  <button
                    type="button"
                    className="rounded-md border border-border px-2 py-0.5 text-[11.5px] font-medium hover:bg-muted disabled:opacity-50"
                    disabled={busy !== null}
                    onClick={async () => {
                      setBusy(entry.id);
                      try {
                        const outcome = await revert(entry.revert!.action);
                        setResults((r) => ({ ...r, [entry.id]: outcome }));
                      } catch (error) {
                        setResults((r) => ({ ...r, [entry.id]: { ok: false, detail: error instanceof Error ? error.message : "failed" } }));
                      } finally {
                        setBusy(null);
                      }
                    }}
                  >
                    {busy === entry.id ? "Reverting…" : entry.revert.label}
                  </button>
                ) : entry.noRevert && canRevert ? (
                  <span className="text-[11px] text-muted-foreground" title={entry.noRevert}>
                    no revert
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
