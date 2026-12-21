"use client";

/**
 * The pools editor (2026-12-20 plan, Phase 4): accounts × callers. It shows
 * what a save would do before it is made ("Bob runs on Claude: 1 account, 42%
 * of the week left"), warns about an empty or exhausted pool, keeps the
 * fallback at `any` unless changed, and writes only with the ETag it read: a
 * 412 reloads the grid and says what changed instead of overwriting it.
 *
 * One switch, one meaning: an edit to Bob's column also switches the
 * governor's per-account flag, and where the two disagree (an edit made in
 * the proxy's own UI, say) the editor shows it and offers to align either way.
 */

import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { cn } from "@gmacko/core/ui";
import type { BudgetPolicy, HostSnapshotWire, ProxyClientPool, ProxyClientPoolsWire } from "@bob/ws";
import { providerLabel } from "@bob/ws";

import {
  buildPoolGrid,
  describePoolChanges,
  detectDrift,
  followsEveryone,
  governorFollowsPool,
  governorForGrid,
  isAllowed,
  isReadOnly,
  poolFollowsGovernor,
  poolLabeller,
  poolsFromGrid,
  POOL_CALLERS,
  previewPools,
  setFallback,
  toggleAllowed,
  type PoolAccount,
  type PoolGrid,
} from "@bob/ws/accounts";
import type { ProxyControls } from "./use-proxy-host";

const BUTTON = "rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY = "rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50";
const errorText = (error: unknown) => (error instanceof Error && error.message ? error.message : "no answer");
const LINE_TONE = { ok: "text-muted-foreground", warn: "text-amber-700 dark:text-amber-300", bad: "text-rose-700 dark:text-rose-300" } as const;

export interface PoolsEditorProps {
  doc: ProxyClientPoolsWire;
  etag: string | null;
  snapshot: HostSnapshotWire | null;
  accounts: readonly PoolAccount[];
  controls: ProxyControls;
  /** The governor's live policy and how to save it; absent when budget.state did not load. */
  policy?: BudgetPolicy;
  savePolicy?: (policy: BudgetPolicy, note: string) => Promise<void>;
  /** Called with the proxy's answer after a save or a 412, so the page's cached document moves on. */
  onDocument: (doc: ProxyClientPoolsWire, etag: string | null) => void;
}

export function PoolsEditor({ doc, etag, snapshot, accounts, controls, policy, savePolicy, onDocument }: PoolsEditorProps) {
  // Heartbeats bring a new object every time; key on the content so a draft survives them.
  const callersKey = JSON.stringify(snapshot?.proxy?.callers ?? null);
  const callers = useMemo(() => {
    const parsed = JSON.parse(callersKey) as { bob: string[]; server: string[] } | null;
    return parsed ?? undefined;
  }, [callersKey]);
  const live = useMemo(() => buildPoolGrid(doc, callers), [doc, callers]);
  const [grid, setGrid] = useState<PoolGrid>(live);
  const [notice, setNotice] = useState<{ tone: "ok" | "bad"; lines: string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [undo, setUndo] = useState<ProxyClientPool[] | null>(null);
  const queryClient = useQueryClient();

  // A fresh document (after a save, a 412 or a refetch) resets the draft.
  useEffect(() => {
    setGrid(live);
    setAcknowledged(false);
  }, [live]);

  const names = useMemo(() => new Map(accounts.map((a) => [a.authIndex, a.name])), [accounts]);
  const accountName = (idx: string) => names.get(idx) ?? `account ${idx.slice(0, 8)}`;
  const labelPool = poolLabeller(grid);
  const draft = poolsFromGrid(grid);
  const changes = describePoolChanges(doc.pools, draft.pools, { accountName, poolLabel: labelPool });
  const preview = previewPools(grid, accounts);
  const warnings = preview.filter((line) => line.tone !== "ok");
  const governorChange = policy ? governorForGrid(policy, live, grid, accounts) : null;
  const drift = policy ? detectDrift(policy, live, accounts) : [];
  const providers = [...new Set(accounts.map((a) => a.provider))].sort();

  const write = async (pools: ProxyClientPool[], baseEtag: string | null, nextPolicy: BudgetPolicy | null, note: string) => {
    if (!baseEtag) {
      setNotice({ tone: "bad", lines: ["The proxy sent no ETag with the pools, so Bob cannot write them safely. Reload and try again."] });
      return false;
    }
    setSaving(true);
    setNotice(null);
    try {
      let answer: Awaited<ReturnType<ProxyControls["manage"]>>;
      try {
        answer = await controls.manage("client_pools_set", { params: { pools, etag: baseEtag } });
      } catch (error) {
        setNotice({ tone: "bad", lines: [`Nothing was saved: ${errorText(error)}`] });
        return false;
      }
      const current = answer.data?.kind === "client_pools" ? answer.data : undefined;
      if (answer.conflict) {
        const moved = current ? describePoolChanges(doc.pools, current.pools, { accountName, poolLabel: labelPool }) : [];
        setNotice({
          tone: "bad",
          lines: [
            "The pools changed on the proxy since this page read them, so nothing was saved. The grid now shows the proxy's pools:",
            ...(moved.length ? moved : ["(the change did not touch anything shown here)"]),
          ],
        });
        if (current) onDocument(current, answer.etag ?? null);
        return false;
      }
      if (!answer.ok || !current) {
        setNotice({ tone: "bad", lines: [`The proxy refused: ${answer.detail ?? "no answer"}`] });
        return false;
      }
      onDocument(current, answer.etag ?? null);
      // The pools are saved from here on, so Undo is offered whatever the governor does.
      setUndo(doc.pools);
      void queryClient.invalidateQueries({ queryKey: ["rpc", "accounts.events"] });
      if (nextPolicy && savePolicy) {
        try {
          await savePolicy(nextPolicy, note);
        } catch (error) {
          setNotice({
            tone: "bad",
            lines: [
              `The pools were saved, but the governor did not take the matching change: ${errorText(error)}`,
              "The governor and Bob's pool now disagree. Use \u201cGovernor follows the pool\u201d below, or Undo.",
            ],
          });
          return true;
        }
      }
      setNotice({ tone: "ok", lines: ["Saved. The proxy applies the pools to the next request."] });
      return true;
    } finally {
      setSaving(false);
    }
  };

  const save = () => {
    if (draft.error) return;
    void write(draft.pools, etag, governorChange, "Bob's pool changed in the pools editor");
  };

  return (
    <section aria-labelledby="pools-title" className="rounded-2xl border border-border bg-card p-4 shadow-sm" id="pools" data-testid="pools-editor">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="pools-title" className="font-display text-base font-semibold">
          Who may use which account
        </h2>
        <span className="text-xs text-muted-foreground">The proxy picks a caller's pool by its client key; an unticked account is never offered to that caller.</span>
      </div>

      {grid.notes.length ? (
        <ul className="mb-3 space-y-0.5 text-xs text-muted-foreground">
          {grid.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}

      {accounts.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">No accounts with an account index have reported yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-sm">
            <thead>
              <tr className="border-b border-border text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-medium">Account</th>
                {POOL_CALLERS.map((caller) => {
                  const pool = grid.callers[caller.key];
                  const readOnly = isReadOnly(grid, caller.key);
                  return (
                    <th key={caller.key} className="px-2 py-2 text-center font-medium">
                      <div>{caller.label}</div>
                      <label className="mt-1 inline-flex items-center gap-1 text-[11px] font-normal">
                        if empty:
                        <select
                          aria-label={`${caller.label}: when no account in the pool can serve`}
                          className="rounded border border-border bg-background px-1 py-0.5"
                          value={pool.sharesWith ? grid.callers[pool.sharesWith].fallback : pool.fallback}
                          disabled={readOnly}
                          onChange={(event) => setGrid((g) => setFallback(g, caller.key, event.target.value === "deny" ? "deny" : "any"))}
                        >
                          <option value="any">use any account</option>
                          <option value="deny">fail the request</option>
                        </select>
                      </label>
                      {pool.inherited ? <div className="text-[10.5px] font-normal">{followsEveryone(grid, caller.key) ? "follows Everyone else today" : "keeps today\u2019s access: saving gives it its own pool"}</div> : null}
                      {pool.sharesWith ? <div className="text-[10.5px] font-normal">shares Bob runs' key</div> : null}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {providers.map((provider) => (
                <ProviderRows key={provider} provider={provider} grid={grid} accounts={accounts} onToggle={(caller, account) => setGrid((g) => toggleAllowed(g, caller, account, accounts))} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div>
          <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">If you save</h3>
          <ul className="space-y-0.5 text-[12.5px]" data-testid="pools-preview">
            {preview.map((line) => (
              <li key={`${line.caller}-${line.provider}`} className={LINE_TONE[line.tone]}>
                {line.tone === "ok" ? "" : "⚠ "}
                {line.text}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="mb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">Changes</h3>
          {changes.length ? (
            <ul className="space-y-0.5 text-[12.5px]" data-testid="pools-changes">
              {changes.map((change) => (
                <li key={change}>{change}</li>
              ))}
              {governorChange ? <li className="text-primary">The governor's per-account switch follows Bob's column.</li> : null}
            </ul>
          ) : (
            <p className="text-[12.5px] text-muted-foreground">Tick or untick a cell to draft a change.</p>
          )}
          {draft.error ? <p className="mt-1 text-[12.5px] text-rose-700 dark:text-rose-300">{draft.error}</p> : null}
        </div>
      </div>

      {notice ? (
        <div role="status" className={cn("mt-3 rounded-lg border px-3 py-2 text-[12.5px]", notice.tone === "ok" ? "border-emerald-500/40 text-emerald-800 dark:text-emerald-200" : "border-rose-500/40 text-rose-800 dark:text-rose-200")} data-testid="pools-notice">
          {notice.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {warnings.length && changes.length ? (
          <label className="flex items-center gap-1.5 text-[12px] text-amber-800 dark:text-amber-200">
            <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
            Save with {warnings.length} warning{warnings.length === 1 ? "" : "s"}
          </label>
        ) : null}
        <button type="button" className={BUTTON} disabled={!changes.length || saving} onClick={() => setGrid(live)}>
          Discard
        </button>
        <button type="button" className={PRIMARY} disabled={!changes.length || saving || Boolean(draft.error) || (warnings.length > 0 && !acknowledged)} onClick={save} data-testid="pools-save">
          {saving ? "Saving…" : "Save pools"}
        </button>
        {undo ? (
          <button
            type="button"
            className={BUTTON}
            disabled={saving}
            onClick={() => {
              const previous = undo;
              setUndo(null);
              // The governor follows Bob's column back as well.
              const back = policy ? governorForGrid(policy, live, buildPoolGrid({ ...doc, pools: previous }, callers), accounts) : null;
              void write(previous, etag, back, "Undid a pools change");
            }}
          >
            Undo last save
          </button>
        ) : null}
      </div>

      {drift.length ? (
        <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-50/60 p-3 text-[12.5px] dark:bg-amber-900/15" data-testid="pools-drift">
          <h3 className="font-semibold text-amber-900 dark:text-amber-200">The governor and Bob's pool disagree</h3>
          <ul className="mt-1 space-y-0.5">
            {drift.map((item) => (
              <li key={item.authIndex}>{item.text}</li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={!policy || !savePolicy || saving}
              onClick={async () => {
                const next = policy ? governorFollowsPool(policy, live, accounts) : null;
                if (!next || !savePolicy) return;
                setSaving(true);
                try {
                  await savePolicy(next, "Governor follows Bob's pool");
                  setNotice({ tone: "ok", lines: ["The governor now matches Bob's pool."] });
                } catch (error) {
                  setNotice({ tone: "bad", lines: [`The governor did not change: ${errorText(error)}`] });
                } finally {
                  setSaving(false);
                }
              }}
            >
              Governor follows the pool
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={!policy || isReadOnly(live, "bob")}
              onClick={() => {
                const next = policy ? poolFollowsGovernor(live, policy, accounts) : null;
                if (next) setGrid(next);
              }}
            >
              Pool follows the governor (review, then save)
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function ProviderRows({
  provider,
  grid,
  accounts,
  onToggle,
}: {
  provider: string;
  grid: PoolGrid;
  accounts: readonly PoolAccount[];
  onToggle: (caller: (typeof POOL_CALLERS)[number]["key"], account: PoolAccount) => void;
}) {
  const rows = accounts.filter((a) => a.provider === provider);
  return (
    <>
      <tr>
        <td colSpan={4} className="pt-3 pb-1 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {providerLabel(provider)}
        </td>
      </tr>
      {rows.map((account) => (
        <tr key={account.authIndex} data-testid={`pools-row-${account.authIndex}`}>
          <td className="py-1.5 pr-3">
            <span className="font-mono text-xs">{account.name}</span>
            {account.status !== "ready" ? <span className="ml-2 text-[11px] text-amber-700 dark:text-amber-300">{account.status}</span> : null}
          </td>
          {POOL_CALLERS.map((caller) => {
            const allowed = isAllowed(grid, caller.key, account);
            const readOnly = isReadOnly(grid, caller.key);
            return (
              <td key={caller.key} className="px-2 py-1.5 text-center">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={allowed}
                  aria-label={`${caller.label} may use ${account.name}`}
                  disabled={readOnly}
                  onClick={() => onToggle(caller.key, account)}
                  className={cn(
                    "inline-flex size-6 items-center justify-center rounded-md border text-sm font-bold transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50",
                    allowed ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "border-border text-muted-foreground",
                  )}
                >
                  {allowed ? "✓" : "–"}
                </button>
              </td>
            );
          })}
        </tr>
      ))}
    </>
  );
}
