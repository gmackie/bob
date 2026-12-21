"use client";

/**
 * The provider page's two charts: when each account's windows reset over the
 * next seven days, and how the accounts compare on weekly use and on who
 * spent them. Shapes come from provider-model.ts.
 */

import Link from "next/link";

import { cn } from "@gmacko/core/ui";

import { meterTone } from "./accounts-model";
import type { ResetTimeline, WeeklyCompareRow } from "./provider-model";

const MARKER: Record<string, string> = { ok: "bg-emerald-500", mid: "bg-amber-500", hi: "bg-rose-500" };
const CALLER_FILL: Record<string, string> = { bob: "bg-primary", server: "bg-[var(--budget-short)]", interactive: "bg-[var(--budget-you)]" };

export function ResetTimelineView({ timeline }: { timeline: ResetTimeline }) {
  if (timeline.rows.length === 0 || timeline.empty) {
    return <p className="py-4 text-sm text-muted-foreground">No window resets in the next 7 days, or no meter reports a reset time yet.</p>;
  }
  return (
    <div className="text-[12px]" data-testid="reset-timeline">
      <div className="relative ml-[9.5rem] h-4 text-[10.5px] text-muted-foreground">
        {timeline.days.map((day) => (
          <span key={day.offsetPct} className="absolute -translate-x-1/2" style={{ left: `${day.offsetPct}%` }}>
            {day.label}
          </span>
        ))}
      </div>
      <ul className="space-y-1.5">
        {timeline.rows.map((row) => (
          <li key={row.key} className="flex items-center gap-2">
            <span className="w-[9rem] shrink-0 truncate font-mono text-[11px] text-muted-foreground">
              {row.href ? (
                <Link href={row.href} className="hover:text-primary">
                  {row.name}
                </Link>
              ) : (
                row.name
              )}
            </span>
            <div className="relative h-5 flex-1 rounded bg-muted/60">
              {timeline.days.map((day) => (
                <span key={day.offsetPct} className="absolute inset-y-0 w-px bg-border" style={{ left: `${day.offsetPct}%` }} aria-hidden />
              ))}
              {row.markers.map((marker) => (
                <span
                  key={marker.key}
                  title={marker.title}
                  aria-label={marker.title}
                  className={cn(
                    "absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-card",
                    MARKER[meterTone(marker.usedPct)],
                    marker.window === "weekly" ? "size-3.5" : "size-2.5",
                  )}
                  style={{ left: `${Math.min(99, Math.max(1, marker.offsetPct))}%` }}
                />
              ))}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-muted-foreground">Large dots are weekly windows; colour is how full the window is now.</p>
    </div>
  );
}

export function WeeklyComparisonView({ rows, rangeLabel }: { rows: readonly WeeklyCompareRow[]; rangeLabel: string }) {
  if (rows.length === 0) return <p className="py-4 text-sm text-muted-foreground">No accounts to compare.</p>;
  return (
    <div className="space-y-3" data-testid="weekly-comparison">
      {rows.map((row) => (
        <div key={row.key} className="grid grid-cols-[9rem_1fr] items-center gap-x-3 gap-y-1 text-[12px]">
          <span className="truncate font-mono text-[11px] text-muted-foreground">
            {row.href ? (
              <Link href={row.href} className="hover:text-primary">
                {row.name}
              </Link>
            ) : (
              row.name
            )}
          </span>
          <div>
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>Week</span>
              <span className="tabular-nums">{row.weekLabel}</span>
            </div>
            <div className="mt-0.5 h-2 overflow-hidden rounded bg-muted">
              {row.weekUsedPct !== null ? <div className={cn("h-full rounded", MARKER[meterTone(row.weekUsedPct)])} style={{ width: `${row.weekUsedPct}%` }} /> : null}
            </div>
          </div>
          <span />
          <div>
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>Who used it · {rangeLabel}</span>
              <span className="tabular-nums">{row.totalTokens > 0 ? `${row.sharePct}% of this provider's tokens` : "no use"}</span>
            </div>
            <div className="mt-0.5 flex h-2 overflow-hidden rounded bg-muted" role="img" aria-label={row.callers.map((c) => `${c.label} ${c.pct}%`).join(", ")}>
              {row.callers.map((c) => (c.pct > 0 ? <div key={c.caller} className={CALLER_FILL[c.caller]} style={{ width: `${c.pct}%` }} title={`${c.label} ${c.pct}%`} /> : null))}
            </div>
          </div>
        </div>
      ))}
      <div className="flex flex-wrap gap-3 pt-1 text-[11px] text-muted-foreground">
        <Legend className={CALLER_FILL.bob!} label="Bob runs" />
        <Legend className={CALLER_FILL.server!} label="Bob server-side" />
        <Legend className={CALLER_FILL.interactive!} label="You and everyone else" />
      </div>
    </div>
  );
}

function Legend({ className, label }: { className: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn("inline-block h-2 w-3.5 rounded-sm", className)} />
      {label}
    </span>
  );
}
