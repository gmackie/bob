"use client";

/**
 * The governor's card on an account page (2026-12-20 plan, Phases 3 and 4):
 * its view of the account, "Bob may use this account" as one switch over both
 * the governor and Bob's pool, the drift between them with a way to align
 * either side, and the per-account overrides. Owner-only.
 */

import { useEffect, useMemo, useState } from "react";

import { cn } from "@gmacko/core/ui";
import type { BudgetPolicy, ProxyClientPoolsWire } from "@bob/ws";

import type { GovernorView } from "./account-page-model";
import { GovernorSummary, Section } from "./account-sections";
import { BUTTON, Notice, PRIMARY } from "./controls-ui";
import { applyOverrideDraft, overrideDraftFrom, type OverrideDraft } from "./governor-model";
import {
  buildPoolGrid,
  describePoolChanges,
  detectDrift,
  governorEnabled,
  governorFollowsPool,
  isReadOnly,
  poolFollowsGovernor,
  poolLabeller,
  poolsFromGrid,
  switchBobAccess,
  withAccountEnabled,
  type PoolAccount,
} from "./pools-model";
import type { ProxyControls } from "./use-proxy-host";

export interface PoolsState {
  doc: ProxyClientPoolsWire;
  etag: string | null;
  callers: { bob: string[]; server: string[] } | undefined;
  /** Store the proxy's answer (after a save or a 412) so every view moves on. */
  onDocument: (doc: ProxyClientPoolsWire, etag: string | null) => void;
}

export function GovernorCard({
  view,
  policy,
  savePolicy,
  account,
  accounts,
  pools,
  controls,
}: {
  view: GovernorView;
  policy: BudgetPolicy;
  savePolicy: (policy: BudgetPolicy, note: string) => Promise<void>;
  account: PoolAccount;
  accounts: readonly PoolAccount[];
  pools: PoolsState | null;
  controls: ProxyControls;
}) {
  const [draft, setDraft] = useState<OverrideDraft>(() => overrideDraftFrom(view.overrides));
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const overridesKey = JSON.stringify(view.overrides);
  useEffect(() => setDraft(overrideDraftFrom(JSON.parse(overridesKey))), [overridesKey]);

  const grid = useMemo(() => (pools ? buildPoolGrid(pools.doc, pools.callers) : null), [pools]);
  const drift = grid ? detectDrift(policy, grid, [account]) : [];
  const applied = applyOverrideDraft(policy, view.accountId, { ...draft, enabled: view.enabled });

  const writePools = async (nextGrid: NonNullable<typeof grid>): Promise<boolean> => {
    if (!pools || !grid) return false;
    const { pools: list, error } = poolsFromGrid(nextGrid);
    if (error) {
      setNotice({ ok: false, text: error });
      return false;
    }
    if (!pools.etag) {
      setNotice({ ok: false, text: "The proxy sent no ETag with the pools; reload the page." });
      return false;
    }
    const answer = await controls.manage("client_pools_set", { params: { pools: list, etag: pools.etag } });
    const current = answer.data?.kind === "client_pools" ? answer.data : undefined;
    if (answer.conflict) {
      const moved = current ? describePoolChanges(pools.doc.pools, current.pools, { accountName: (i) => (i === account.authIndex ? account.name : `account ${i.slice(0, 8)}`), poolLabel: poolLabeller(grid) }) : [];
      setNotice({ ok: false, text: `The pools changed on the proxy since this page read them, so nothing was saved${moved.length ? `: ${moved.join("; ")}` : ""}. Try again.` });
      if (current) pools.onDocument(current, answer.etag ?? null);
      return false;
    }
    if (!answer.ok || !current) {
      setNotice({ ok: false, text: `The proxy refused: ${answer.detail ?? "no answer"}` });
      return false;
    }
    pools.onDocument(current, answer.etag ?? null);
    return true;
  };

  /** Run one save with the card busy, and show a failure instead of dropping it. */
  const guarded = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
    } catch (error) {
      setNotice({ ok: false, text: error instanceof Error && error.message ? error.message : "Could not save" });
    } finally {
      setBusy(false);
    }
  };

  /** One switch: Bob may (or may not) use this account, in the governor and in Bob's pool. */
  const switchBob = (allowed: boolean) =>
    guarded(async () => {
      const plan = grid ? switchBobAccess(grid, policy, account, allowed, accounts) : { grid: null, policy: governorEnabled(policy, view.accountId) === allowed ? null : withAccountEnabled(policy, view.accountId, allowed) };
      if (plan.grid && !(await writePools(plan.grid))) return;
      if (plan.policy) {
        try {
          await savePolicy(plan.policy, `${allowed ? "on" : "off"} for Bob: ${account.name}`);
        } catch (error) {
          const why = error instanceof Error && error.message ? error.message : "no answer";
          throw new Error(plan.grid ? `Bob's pool changed, but the governor did not: ${why}. Use \u201cGovernor follows the pool\u201d below.` : `The governor did not change: ${why}`);
        }
      }
      const poolNote = !grid ? " Bob's pool could not be read, so only the governor changed." : grid && isReadOnly(grid, "bob") ? " Bob cannot have its own pool yet, so only the governor changed." : "";
      setNotice({ ok: true, text: `${allowed ? "Bob may use this account again." : "Bob no longer uses this account."}${poolNote}` });
    });

  return (
    <Section title="The governor's view" testId="governor-card">
      <GovernorSummary view={view} />

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border p-3">
        <div>
          <div className="text-[13px] font-medium">Bob may use this account</div>
          <p className="text-[11.5px] text-muted-foreground">One switch: the governor stops giving it runs and the proxy stops sending Bob's requests to it.</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={view.enabled}
          disabled={busy}
          onClick={() => void switchBob(!view.enabled)}
          className={cn("relative h-6 w-11 shrink-0 rounded-full border border-border transition-colors disabled:opacity-50", view.enabled ? "bg-primary" : "bg-muted")}
          data-testid="governor-bob-switch"
        >
          <span className={cn("absolute top-0.5 size-5 rounded-full bg-card shadow transition-transform", view.enabled ? "translate-x-5" : "translate-x-0.5")} />
          <span className="sr-only">Bob may use this account</span>
        </button>
      </div>

      {drift.length && grid ? (
        <div className="mt-2 rounded-lg border border-amber-500/40 bg-amber-50/60 p-2.5 text-[12.5px] dark:bg-amber-900/15" data-testid="governor-drift">
          <p>{drift[0]!.text}. This usually means the pool was edited in the proxy's own UI.</p>
          <div className="mt-1.5 flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() =>
                void guarded(async () => {
                  const next = governorFollowsPool(policy, grid, [account]);
                  if (!next) return;
                  await savePolicy(next, `governor follows Bob's pool: ${account.name}`);
                  setNotice({ ok: true, text: "The governor now matches Bob's pool for this account." });
                })
              }
            >
              Governor follows the pool
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy || isReadOnly(grid, "bob")}
              onClick={() =>
                void guarded(async () => {
                  const next = poolFollowsGovernor(grid, policy, accounts, [account]);
                  if (next && (await writePools(next))) setNotice({ ok: true, text: "Bob's pool now matches the governor for this account." });
                })
              }
            >
              Pool follows the governor
            </button>
          </div>
        </div>
      ) : null}

      <div className="mt-3">
        <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Overrides for this account</h3>
        <div className="grid gap-2 sm:grid-cols-3">
          {(
            [
              ["reservePct", "Interactive reserve", policy.reservePct, 0, 60],
              ["shortCeilingPct", "5-hour ceiling", policy.shortCeilingPct, 10, 100],
              ["landingPct", "Landing target", policy.landingPct, 10, 100],
            ] as const
          ).map(([key, label, fallback, min, max]) => {
            const value = draft[key];
            return (
              <label key={key} className="rounded-lg border border-border p-2 text-[12px]">
                <span className="flex items-center justify-between gap-2">
                  <span className="font-medium">{label}</span>
                  <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                    <input type="checkbox" checked={value === null} onChange={(event) => setDraft((d) => ({ ...d, [key]: event.target.checked ? null : fallback }))} />
                    default
                  </span>
                </span>
                <span className="mt-1 flex items-center gap-1">
                  <input
                    type="number"
                    min={min}
                    max={max}
                    disabled={value === null}
                    value={value ?? fallback}
                    onChange={(event) => setDraft((d) => ({ ...d, [key]: Number(event.target.value) }))}
                    className="w-20 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs disabled:opacity-60"
                    aria-label={`${label} for this account`}
                  />
                  %{value === null ? <span className="text-[11px] text-muted-foreground"> (policy-wide)</span> : null}
                </span>
              </label>
            );
          })}
        </div>
        {applied.errors.map((error) => (
          <p key={error} className="mt-1 text-[12px] text-rose-700 dark:text-rose-300">
            {error}
          </p>
        ))}
        <div className="mt-2 flex gap-2">
          <button type="button" className={BUTTON} disabled={!applied.changed || busy} onClick={() => setDraft(overrideDraftFrom(view.overrides))}>
            Discard
          </button>
          <button
            type="button"
            className={PRIMARY}
            disabled={!applied.changed || applied.errors.length > 0 || busy}
            onClick={async () => {
              setBusy(true);
              try {
                await savePolicy(applied.policy, `overrides for ${account.name}`);
                setNotice({ ok: true, text: "Overrides saved; the governor uses them on its next tick." });
              } catch (error) {
                setNotice({ ok: false, text: error instanceof Error ? error.message : "Could not save" });
              } finally {
                setBusy(false);
              }
            }}
            data-testid="governor-overrides-save"
          >
            Save overrides
          </button>
        </div>
      </div>
      <Notice notice={notice} />
    </Section>
  );
}
