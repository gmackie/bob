"use client";

/**
 * The account grid's pieces (2026-12-20 plan, "What you'll see"): a card per
 * account with its status dot, pool chips, every meter, three numbers and a
 * request spark; plus the range picker and the meter bar the account page
 * reuses. Everything shown comes from the view-models; nothing is computed
 * here.
 */

import Link from "next/link";

import { cn } from "@gmacko/core/ui";

import { ACCOUNT_RANGES, type AccountRange, type AccountTone, type MeterTone, type MeterView, type SparkBar } from "./accounts-model";
import type { AccountCardModel } from "./provider-model";

export const TONE_DOT: Record<AccountTone, string> = {
  ready: "bg-emerald-500",
  cooling: "bg-amber-500",
  error: "bg-rose-500",
  disabled: "bg-neutral-400",
  stale: "bg-neutral-400",
};

export const TONE_TEXT: Record<AccountTone, string> = {
  ready: "text-emerald-700 dark:text-emerald-300",
  cooling: "text-amber-700 dark:text-amber-300",
  error: "text-rose-700 dark:text-rose-300",
  disabled: "text-muted-foreground",
  stale: "text-muted-foreground",
};

const FILL: Record<MeterTone, string> = { ok: "bg-emerald-500", mid: "bg-amber-500", hi: "bg-rose-500" };

export function RangePicker({ value, onChange, label = "Range" }: { value: AccountRange; onChange: (range: AccountRange) => void; label?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex gap-1" data-testid="account-range-picker">
      {ACCOUNT_RANGES.map((range) => (
        <button
          key={range}
          type="button"
          role="radio"
          aria-checked={value === range}
          onClick={() => onChange(range)}
          className={cn(
            "rounded-full border px-2.5 py-0.5 font-mono text-[11px] transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            value === range ? "border-primary text-primary" : "border-border text-muted-foreground hover:text-foreground",
          )}
        >
          {range}
        </button>
      ))}
    </div>
  );
}

export function MeterBar({ meter, compact }: { meter: MeterView; compact?: boolean }) {
  return (
    <div className={compact ? "my-1.5" : "my-2"} data-testid={`meter-${meter.window}`}>
      <div className="flex justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="font-medium text-foreground/80">{meter.label}</span>
        <span className="tabular-nums" title={`${meter.sourceLabel}, ${meter.observedLabel}`}>
          {meter.valueLabel}
          {meter.stale ? " · stale" : ""}
        </span>
      </div>
      <div className="mt-0.5 h-[7px] overflow-hidden rounded bg-muted" role="meter" aria-valuenow={meter.usedPct} aria-valuemin={0} aria-valuemax={100} aria-label={`${meter.label} used`}>
        <div className={cn("h-full rounded", FILL[meter.tone], meter.stale && "opacity-60")} style={{ width: `${meter.usedPct}%` }} />
      </div>
    </div>
  );
}

export function Spark({ bars, label }: { bars: readonly SparkBar[]; label: string }) {
  if (bars.every((b) => b.requests === 0)) {
    return <p className="mt-2 h-[34px] text-[11px] leading-[34px] text-muted-foreground">No requests in this range</p>;
  }
  return (
    <div className="mt-2 flex h-[34px] items-end gap-[2px]" role="img" aria-label={label}>
      {bars.map((bar) => (
        <i
          key={bar.key}
          title={`${bar.key}: ${bar.requests} request${bar.requests === 1 ? "" : "s"}${bar.failed ? `, ${bar.failed} failed` : ""}`}
          className={cn("flex-1 rounded-t-[2px]", bar.failed > 0 ? "bg-rose-500/60" : "bg-primary/55")}
          style={{ height: `${bar.heightPct}%` }}
        />
      ))}
    </div>
  );
}

export function AccountCard({ card }: { card: AccountCardModel }) {
  const title = (
    <span className="truncate" title={card.name}>
      {card.name}
    </span>
  );
  return (
    <article className="rounded-xl border border-border bg-card px-3.5 py-3 text-[13px] shadow-sm" data-testid={`account-card-${card.key}`}>
      <h3 className="mb-0.5 flex items-center gap-2 font-display text-[15px] font-bold">
        <span className={cn("inline-block size-2.5 shrink-0 rounded-full", TONE_DOT[card.tone])} aria-label={card.statusLabel} />
        {card.href ? (
          <Link href={card.href} className="min-w-0 truncate hover:text-primary">
            {title}
          </Link>
        ) : (
          title
        )}
        {card.chips.map((chip) => (
          <span key={chip.label} title={chip.title} className="shrink-0 rounded-full border border-primary px-2 text-[10.5px] font-medium text-primary">
            {chip.label}
          </span>
        ))}
        {typeof card.inFlight === "number" && card.inFlight > 0 ? <span className="ml-auto shrink-0 font-mono text-[10.5px] text-muted-foreground">{card.inFlight} in flight</span> : null}
      </h3>
      <p className="mb-2 text-[11.5px] text-muted-foreground">
        <span className={TONE_TEXT[card.tone]}>{card.statusLabel}</span>
        {card.sub ? ` · ${card.sub}` : ""}
      </p>
      {card.meters.length ? card.meters.map((meter) => <MeterBar key={meter.window} meter={meter} compact />) : <p className="text-[11.5px] text-muted-foreground">No quota meter reported yet.</p>}
      <div className="mt-2.5 grid grid-cols-3 gap-1.5 text-center">
        {card.stats.map((stat) => (
          <div key={stat.label} className="rounded-lg bg-muted/60 px-1 py-1.5">
            <b className="block font-display text-[15px] tabular-nums text-foreground">{stat.value}</b>
            <span className="text-[10px] tracking-wider text-muted-foreground uppercase">{stat.label}</span>
          </div>
        ))}
      </div>
      <Spark bars={card.spark} label={`Requests over the range for ${card.name}`} />
    </article>
  );
}

export function AccountGrid({ cards, empty }: { cards: readonly AccountCardModel[]; empty: string }) {
  if (cards.length === 0) {
    return <p className="rounded-xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{empty}</p>;
  }
  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(250px,1fr))]" data-testid="account-grid">
      {cards.map((card) => (
        <AccountCard key={card.key} card={card} />
      ))}
    </div>
  );
}
