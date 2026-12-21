"use client";

/**
 * Proxy-wide routing on the providers index (2026-12-20 plan, Phase 4):
 * strategy, session affinity and its time-to-live, each with a plain
 * explanation. It changes how every request picks an account, so saving
 * takes a typed confirmation, and every write carries the ETag it read; a 412
 * shows what moved instead of overwriting it.
 */

import { useEffect, useState } from "react";

import { cn } from "@gmacko/core/ui";
import type { ProxyRoutingWire } from "@bob/ws";
import { PROXY_ROUTING_STRATEGIES } from "@bob/ws";

import {
  AFFINITY_EXPLAIN,
  confirmationMatches,
  describeRoutingConflict,
  proxyRoutingChanges,
  proxyRoutingDraft,
  ROUTING_CONFIRM_PHRASE,
  STRATEGY_COPY,
  type ProxyRoutingDraft,
} from "@bob/ws/accounts";
import type { ProxyControls } from "./use-proxy-host";

const BUTTON = "rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";

export function ProxyRoutingCard({
  routing,
  etag,
  controls,
  onReload,
  canEdit,
}: {
  routing: ProxyRoutingWire;
  etag: string | null;
  controls: ProxyControls;
  onReload: () => void;
  canEdit: boolean;
}) {
  const [draft, setDraft] = useState<ProxyRoutingDraft>(() => proxyRoutingDraft(routing));
  const [typed, setTyped] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const routingKey = JSON.stringify(routing);
  useEffect(() => {
    setDraft(proxyRoutingDraft(JSON.parse(routingKey) as ProxyRoutingWire));
    setTyped("");
  }, [routingKey]);

  const { changes, lines, errors } = proxyRoutingChanges(routing, draft);
  const strategy = (STRATEGY_COPY as Record<string, { label: string; explain: string }>)[draft.strategy];

  const save = async () => {
    setSaving(true);
    setNotice(null);
    let current = etag;
    let applied = 0;
    // Each field is its own write; when a later one fails, say which went through.
    const partly = () => (applied > 0 ? [`${applied} of ${changes.length} changes were saved before this one; the proxy has them now.`] : []);
    try {
      for (const change of changes) {
        if (!current) {
          setNotice({ ok: false, lines: [...partly(), "The proxy sent no ETag with its config, so Bob cannot write it safely."] });
          if (applied > 0) onReload();
          return;
        }
        const answer = await controls.manage("routing_set", { params: { routing: change, etag: current } });
        if (answer.conflict) {
          const now = answer.data?.kind === "routing" ? answer.data : undefined;
          setNotice({ ok: false, lines: [...partly(), "The proxy's config changed since this page read it; that change was not saved.", ...(now ? describeRoutingConflict(routing, now) : [])] });
          onReload();
          return;
        }
        if (!answer.ok) {
          setNotice({ ok: false, lines: [...partly(), `The proxy refused: ${answer.detail ?? "no answer"}`] });
          onReload();
          return;
        }
        applied += 1;
        current = answer.etag ?? null;
      }
      setNotice({ ok: true, lines: ["Saved. It applies to the next request."] });
      onReload();
    } finally {
      setSaving(false);
      setTyped("");
    }
  };

  return (
    <section aria-labelledby="routing-title" className="rounded-2xl border border-border bg-card p-4 shadow-sm" data-testid="proxy-routing-card">
      <h2 id="routing-title" className="font-display text-base font-semibold">
        How the proxy picks an account
      </h2>
      <p className="mb-3 text-xs text-muted-foreground">These apply to every request through the proxy, Bob's and yours.</p>

      <fieldset disabled={!canEdit || saving} className="space-y-3">
        <div>
          <div role="radiogroup" aria-label="Routing strategy" className="inline-flex rounded-lg border border-border bg-muted/60 p-0.5">
            {PROXY_ROUTING_STRATEGIES.map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={draft.strategy === value}
                onClick={() => setDraft((d) => ({ ...d, strategy: value }))}
                className={cn("rounded-md px-2.5 py-1 text-[12px] font-medium", draft.strategy === value ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}
              >
                {STRATEGY_COPY[value].label}
              </button>
            ))}
          </div>
          <p className="mt-1 text-[12px] text-muted-foreground">{strategy?.explain ?? `The proxy reports "${draft.strategy}".`}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-[13px]">
            <input type="checkbox" checked={draft.sessionAffinity} onChange={(event) => setDraft((d) => ({ ...d, sessionAffinity: event.target.checked }))} />
            Session affinity
          </label>
          <label className="flex items-center gap-2 text-[13px]">
            Binding time-to-live
            <input
              value={draft.sessionAffinityTtl}
              onChange={(event) => setDraft((d) => ({ ...d, sessionAffinityTtl: event.target.value }))}
              placeholder="default"
              className="w-20 rounded-md border border-border bg-background px-2 py-0.5 font-mono text-xs"
              aria-label="Binding time-to-live, for example 30m or 1h"
            />
          </label>
        </div>
        <p className="text-[12px] text-muted-foreground">{AFFINITY_EXPLAIN}</p>
      </fieldset>

      {lines.length || errors.length ? (
        <div className="mt-3 rounded-lg border border-border p-3 text-[12.5px]">
          {lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
          {errors.map((error) => (
            <p key={error} className="text-rose-700 dark:text-rose-300">
              {error}
            </p>
          ))}
          {changes.length && !errors.length ? (
            <label className="mt-2 flex flex-wrap items-center gap-2">
              Type <code className="font-mono">{ROUTING_CONFIRM_PHRASE}</code> to save:
              <input value={typed} onChange={(event) => setTyped(event.target.value)} className="w-36 rounded-md border border-border bg-background px-2 py-0.5 text-xs" aria-label="Confirmation" autoComplete="off" />
            </label>
          ) : null}
          <div className="mt-2 flex gap-2">
            <button type="button" className={BUTTON} disabled={saving} onClick={() => setDraft(proxyRoutingDraft(routing))}>
              Discard
            </button>
            <button
              type="button"
              className="rounded-md bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canEdit || saving || errors.length > 0 || changes.length === 0 || !confirmationMatches(typed)}
              onClick={() => void save()}
              data-testid="proxy-routing-save"
            >
              {saving ? "Saving…" : "Save for all traffic"}
            </button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <div role="status" className={cn("mt-3 text-[12.5px]", notice.ok ? "text-emerald-700 dark:text-emerald-300" : "text-rose-700 dark:text-rose-300")}>
          {notice.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}
    </section>
  );
}
