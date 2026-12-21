"use client";

/**
 * The providers index table (2026-12-20 plan, Phase 3): one row per provider
 * with its account states, the capacity left, the next reset, what is in
 * flight and who is using it.
 */

import Link from "next/link";

import { cn } from "@gmacko/core/ui";

import type { ProviderIndexRow } from "./provider-model";

const TONE_DOT: Record<ProviderIndexRow["tone"], string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  bad: "bg-rose-500",
  idle: "bg-neutral-400",
};
const CALLER_FILL: Record<string, string> = { bob: "bg-primary", server: "bg-[var(--budget-short)]", interactive: "bg-[var(--budget-you)]" };

export function ProvidersTable({ rows, loading }: { rows: readonly ProviderIndexRow[]; loading?: boolean }) {
  if (rows.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground" data-testid="providers-empty">
        {loading ? "Loading providers…" : "No proxy account has reported yet. Accounts appear after the runner's next heartbeat."}
      </p>
    );
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-border" data-testid="providers-table">
      <table className="w-full min-w-[720px] text-sm">
        <thead>
          <tr className="border-b border-border bg-muted/40 text-left text-xs font-medium tracking-wider text-muted-foreground uppercase">
            <th className="px-4 py-2.5">Provider</th>
            <th className="px-4 py-2.5">Accounts</th>
            <th className="px-4 py-2.5">Capacity left</th>
            <th className="px-4 py-2.5">Next reset</th>
            <th className="px-4 py-2.5 text-right">In flight</th>
            <th className="px-4 py-2.5">Who is using it (24h)</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.provider} className="transition-colors hover:bg-muted/30" data-testid={`providers-row-${row.provider}`}>
              <td className="px-4 py-3">
                <Link href={row.href} className="inline-flex items-center gap-2 font-display font-semibold hover:text-primary">
                  <span className={cn("inline-block size-2.5 rounded-full", TONE_DOT[row.tone])} aria-hidden />
                  {row.label}
                </Link>
              </td>
              <td className="px-4 py-3 text-[13px]">
                <span className="font-medium tabular-nums">{row.accounts}</span>
                <span className="block text-xs text-muted-foreground">{row.statusLabel}</span>
              </td>
              <td className="px-4 py-3">
                <div className="h-1.5 w-28 overflow-hidden rounded bg-muted">
                  {row.capacityLeftPct !== null ? <div className="h-full rounded bg-emerald-500" style={{ width: `${row.capacityLeftPct}%` }} /> : null}
                </div>
                <span className="mt-1 block text-xs text-muted-foreground">{row.capacityLabel}</span>
              </td>
              <td className="px-4 py-3 text-xs text-muted-foreground">{row.nextResetLabel}</td>
              <td className="px-4 py-3 text-right font-mono text-xs">{row.inFlight ?? "–"}</td>
              <td className="px-4 py-3">
                <div className="flex h-1.5 w-32 overflow-hidden rounded bg-muted" role="img" aria-label={row.usageLabel}>
                  {row.usage.map((u) => (u.pct > 0 ? <div key={u.caller} className={CALLER_FILL[u.caller]} style={{ width: `${u.pct}%` }} /> : null))}
                </div>
                <span className="mt-1 block text-xs text-muted-foreground">{row.usageLabel}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
