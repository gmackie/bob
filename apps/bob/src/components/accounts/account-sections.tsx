"use client";

/**
 * The account page's read-only sections (2026-12-20 plan, Phase 3). Each one
 * renders a view-model from account-page-model.ts and says plainly when
 * there is nothing to show.
 */

import Link from "next/link";

import { cn } from "@gmacko/core/ui";

import { MeterBar, TONE_DOT, TONE_TEXT } from "./account-card";
import { quotaPath, type CooldownView, type GovernorView, type IdentityView, type LifecycleRow, type ModelView, type QuotaWindowView, type RunRowView, type UsageView } from "./account-page-model";
import type { EventLine } from "./events-model";

export function Section({ title, children, aside, testId }: { title: string; children: React.ReactNode; aside?: React.ReactNode; testId?: string }) {
  return (
    <section className="rounded-2xl border border-border bg-card p-4 shadow-sm" data-testid={testId}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-base font-semibold">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => <p className="py-2 text-sm text-muted-foreground">{children}</p>;

export function IdentityHeader({ identity }: { identity: IdentityView }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-4" data-testid="account-identity">
      <div>
        <p className="font-mono text-[11px] tracking-[0.2em] text-primary uppercase">{identity.providerLabel} account</p>
        <h1 className="flex items-center gap-2 font-display text-3xl font-semibold">
          <span className={cn("inline-block size-3 rounded-full", TONE_DOT[identity.tone])} aria-hidden />
          {identity.name}
        </h1>
        <p className="mt-1 text-sm">
          <span className={TONE_TEXT[identity.tone]}>{identity.statusLabel}</span>
          {identity.shortIndex ? <span className="ml-2 font-mono text-xs text-muted-foreground">{identity.shortIndex}</span> : null}
        </p>
      </div>
      {identity.facts.length ? (
        <dl className="grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 text-[12.5px]">
          {identity.facts.map((fact) => (
            <div key={fact.label} className="contents">
              <dt className="text-muted-foreground">{fact.label}</dt>
              <dd className="font-medium">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </header>
  );
}

export function QuotaWindows({ windows, from, to }: { windows: readonly QuotaWindowView[]; from: number; to: number }) {
  if (windows.length === 0) return <Empty>No quota window reported for this account yet.</Empty>;
  return (
    <div className="grid gap-4 md:grid-cols-2" data-testid="quota-windows">
      {windows.map((w) => (
        <div key={w.window} className="rounded-xl border border-border p-3">
          {w.current ? <MeterBar meter={w.current} /> : <p className="text-[12px] font-medium">{w.label} · no current reading</p>}
          <svg viewBox="0 0 300 60" className="mt-1 h-16 w-full" role="img" aria-label={`${w.label} use over the range`} preserveAspectRatio="none">
            <line x1="0" y1="0" x2="300" y2="0" stroke="var(--border)" strokeDasharray="2 3" />
            <line x1="0" y1="60" x2="300" y2="60" stroke="var(--border)" />
            {w.points.length > 1 ? <path d={quotaPath(w.points, from, to, 300, 60)} fill="none" stroke="var(--primary)" strokeWidth="1.5" vectorEffect="non-scaling-stroke" /> : null}
          </svg>
          <div className="flex flex-wrap justify-between gap-2 text-[11px] text-muted-foreground">
            <span>{w.pointsLabel}</span>
            <span className={cn(w.weekOverWeek && w.weekOverWeek.deltaPts > 0 ? "text-amber-700 dark:text-amber-300" : "")}>{w.weekOverWeek?.label ?? "no reading from a week ago"}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function UsageTable({ rows, first }: { rows: UsageView["byModel"]; first: string }) {
  if (rows.length === 0) return <Empty>Nothing in this range.</Empty>;
  return (
    <table className="w-full text-[12.5px]">
      <thead>
        <tr className="text-left text-[11px] text-muted-foreground">
          <th className="py-1 font-medium">{first}</th>
          <th className="py-1 text-right font-medium">Requests</th>
          <th className="py-1 text-right font-medium">Failed</th>
          <th className="py-1 text-right font-medium">Tokens</th>
          <th className="py-1 text-right font-medium">p95</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-border">
        {rows.map((row) => (
          <tr key={row.key}>
            <td className="py-1.5 pr-2">
              <span className="font-mono text-xs">{row.label}</span>
              <div className="mt-0.5 h-1 overflow-hidden rounded bg-muted">
                <div className="h-full bg-primary/70" style={{ width: `${row.sharePct}%` }} />
              </div>
            </td>
            <td className="py-1.5 text-right tabular-nums">{row.requests}</td>
            <td className="py-1.5 text-right tabular-nums">{row.failed}</td>
            <td className="py-1.5 text-right tabular-nums">{row.tokens}</td>
            <td className="py-1.5 text-right tabular-nums">{row.p95}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function UsageSections({ usage }: { usage: UsageView }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="account-usage">
      <Section title="Failures and latency">
        <div className="grid grid-cols-3 gap-2 text-center">
          {[
            ["Requests", usage.requests],
            ["Failed", `${usage.failed} · ${usage.failedRate}`],
            ["p50 / p95", `${usage.p50} / ${usage.p95}`],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg bg-muted/60 px-1 py-2">
              <b className="block font-display text-base tabular-nums">{value}</b>
              <span className="text-[10px] tracking-wider text-muted-foreground uppercase">{label}</span>
            </div>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-muted-foreground">Latency is bucketed; p50 and p95 are the bucket bounds. Mean {usage.mean}.</p>
      </Section>
      <Section title="Tokens" aside={<span className="text-xs text-muted-foreground">{usage.totalTokens} in total</span>}>
        {usage.empty ? (
          <Empty>No tokens in this range.</Empty>
        ) : (
          <ul className="space-y-1.5 text-[12.5px]">
            {usage.tokens.map((slice) => (
              <li key={slice.key} className="grid grid-cols-[6.5rem_1fr_4rem] items-center gap-2">
                <span className="text-muted-foreground">{slice.label}</span>
                <div className="h-1.5 overflow-hidden rounded bg-muted">
                  <div className="h-full bg-primary/70" style={{ width: `${slice.pct}%` }} />
                </div>
                <span className="text-right tabular-nums">{slice.value}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="By model">
        <UsageTable rows={usage.byModel} first="Model" />
      </Section>
      <Section title="By caller">
        <UsageTable rows={usage.byCaller} first="Caller" />
      </Section>
    </div>
  );
}

const LIFECYCLE_TONE: Record<LifecycleRow["tone"], string> = {
  ok: "text-emerald-700 dark:text-emerald-300",
  warn: "text-amber-700 dark:text-amber-300",
  bad: "text-rose-700 dark:text-rose-300",
  info: "",
};

export function CooldownsAndToken({ cooldowns, lifecycle, controls }: { cooldowns: readonly CooldownView[]; lifecycle: readonly LifecycleRow[]; controls?: React.ReactNode }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Section title="Cooldowns" aside={controls} testId="account-cooldowns">
        {cooldowns.length === 0 ? (
          <Empty>Not cooling down.</Empty>
        ) : (
          <ul className="divide-y divide-border text-[12.5px]">
            {cooldowns.map((c) => (
              <li key={c.key} className="py-1.5">
                <span className="font-medium">{c.scope}</span>
                <span className="text-muted-foreground"> · {c.liftsLabel}</span>
                {c.reason || c.backoff ? <span className="block text-[11.5px] text-muted-foreground">{[c.reason, c.backoff].filter(Boolean).join(" · ")}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Token" testId="account-token">
        {lifecycle.length === 0 ? (
          <Empty>The proxy reported no token times for this account.</Empty>
        ) : (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[12.5px]">
            {lifecycle.map((row) => (
              <div key={row.label} className="contents">
                <dt className="text-muted-foreground">{row.label}</dt>
                <dd className={LIFECYCLE_TONE[row.tone]}>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </Section>
    </div>
  );
}

const EVENT_DOT: Record<EventLine["tone"], string> = { ok: "bg-emerald-500", warn: "bg-amber-500", bad: "bg-rose-500", info: "bg-primary" };

export function EventTimeline({ lines }: { lines: readonly EventLine[] }) {
  if (lines.length === 0) return <Empty>Nothing has happened to this account since Bob started recording.</Empty>;
  return (
    <ol className="max-h-[420px] space-y-2 overflow-y-auto pr-1" data-testid="account-timeline">
      {lines.map((line) => (
        <li key={line.id} className="grid grid-cols-[5.5rem_0.6rem_1fr] items-baseline gap-2 text-[12.5px]">
          <span className="font-mono text-[11px] text-muted-foreground" title={line.at}>
            {line.agoLabel}
          </span>
          <span className={cn("inline-block size-2 rounded-full", EVENT_DOT[line.tone])} aria-hidden />
          <span>
            <span className="font-medium">{line.title}</span>
            <span className="text-muted-foreground"> · {line.actor}</span>
            {line.detail ? <span className="block text-[11.5px] text-muted-foreground">{line.detail}</span> : null}
          </span>
        </li>
      ))}
    </ol>
  );
}

export function RunsServed({ runs }: { runs: readonly RunRowView[] }) {
  if (runs.length === 0) return <Empty>No Bob run went through this account in this range.</Empty>;
  return (
    <ul className="divide-y divide-border text-[12.5px]" data-testid="account-runs">
      {runs.map((run) => (
        <li key={run.key} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
          <Link href={run.href} className="min-w-0 flex-1 truncate font-medium hover:text-primary">
            {run.title}
          </Link>
          <span className="text-[11px] text-muted-foreground">{run.status}</span>
          <span className="font-mono text-[11px] text-muted-foreground">{run.tokens}</span>
          <span className="text-[11px] text-muted-foreground">
            {run.requests} · {run.whenLabel}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ModelsServed({ models, source }: { models: readonly ModelView[]; source: string }) {
  if (models.length === 0) return <Empty>The proxy has not listed this account's models.</Empty>;
  return (
    <div>
      <ul className="flex flex-wrap gap-1.5" data-testid="account-models">
        {models.map((model) => (
          <li key={model.id} className={cn("rounded-full border px-2 py-0.5 font-mono text-[11px]", model.excluded ? "border-dashed border-border text-muted-foreground line-through" : "border-border")} title={model.excluded ? "Excluded on this account" : undefined}>
            {model.id}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[11px] text-muted-foreground">{source}</p>
    </div>
  );
}

const OVERRIDE_NAMES: Record<GovernorView["overridden"][number], string> = { enabled: "off for Bob", reservePct: "reserve", shortCeilingPct: "5-hour ceiling", landingPct: "landing target" };

export function GovernorSummary({ view }: { view: GovernorView }) {
  const facts: Array<[string, string]> = [
    ["Slots now", String(view.slots)],
    ["Bob runs here", String(view.active)],
    ["Reserve", `${view.reservePct}%${view.effectiveReservePct !== view.reservePct ? ` (${view.effectiveReservePct}% held now)` : ""}`],
    ["Landing target", `${view.landingTargetPct}%`],
    ["Projected landing", `${view.projectedLandingPct}%`],
    ["5-hour ceiling", `${view.shortCeilingPct}%`],
  ];
  return (
    <div data-testid="governor-summary">
      <p className={cn("text-[13px] font-medium", view.slots > 0 ? "text-primary" : "")}>{view.why}</p>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-0.5 text-[12.5px] sm:grid-cols-3">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-[11px] text-muted-foreground">{label}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {view.overridden.length ? <p className="mt-1 text-[11px] text-muted-foreground">Overridden for this account: {view.overridden.map((key) => OVERRIDE_NAMES[key]).join(", ")}.</p> : null}
    </div>
  );
}
