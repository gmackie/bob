"use client";

/**
 * The routing card on an account page (2026-12-20 plan, Phase 4): priority,
 * weight, note, excluded models picked from what the account serves, and the
 * cooling switch. Only changed fields are sent; the values shown afterwards
 * are read back from the proxy's next heartbeat. Owner-only.
 */

import { useEffect, useState } from "react";

import { cn } from "@gmacko/core/ui";
import type { ProxyAccountWire, ProxyCredentialFieldsPatch } from "@bob/ws";

import { Section } from "./account-sections";
import { BUTTON, Notice, PRIMARY } from "./controls-ui";
import { modelChoices, patchConfirmed, routingDraftFrom, routingPatch, type RoutingDraft } from "@bob/ws/accounts";
import type { ProxyControls } from "./use-proxy-host";

export function RoutingCard({ live, models, controls }: { live: ProxyAccountWire; models: readonly string[]; controls: ProxyControls }) {
  const base = routingDraftFrom(live.routing);
  const baseKey = JSON.stringify(base);
  const [draft, setDraft] = useState<RoutingDraft>(base);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [saved, setSaved] = useState<ProxyCredentialFieldsPatch | null>(null);
  useEffect(() => setDraft(JSON.parse(baseKey) as RoutingDraft), [baseKey]);

  const { patch, changes, errors } = routingPatch(base, draft);
  const choices = modelChoices(models, draft.excludedModels);
  const confirmed = saved ? patchConfirmed(live.routing, saved) : false;

  return (
    <Section title="Routing" testId="routing-card" aside={<span className="text-xs text-muted-foreground">How the proxy picks this account against the others</span>}>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-[12px]">
          <span className="font-medium">Priority</span>
          <input value={draft.priority} onChange={(e) => setDraft((d) => ({ ...d, priority: e.target.value }))} placeholder="unset" className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-xs" aria-label="Priority" />
          <span className="text-[11px] text-muted-foreground">Higher is tried first.</span>
        </label>
        <label className="text-[12px]">
          <span className="font-medium">Weight</span>
          <input value={draft.weight} onChange={(e) => setDraft((d) => ({ ...d, weight: e.target.value }))} placeholder="unset" className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-xs" aria-label="Weight" />
          <span className="text-[11px] text-muted-foreground">Share of turns under the weighted strategy.</span>
        </label>
        <label className="text-[12px]">
          <span className="font-medium">Note</span>
          <input value={draft.note} maxLength={500} onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))} placeholder="none" className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1 text-xs" aria-label="Note" />
        </label>
      </div>
      <div className="mt-3">
        <div className="text-[12px] font-medium">Excluded models</div>
        {choices.length === 0 ? (
          <p className="text-[11.5px] text-muted-foreground">The proxy has not listed this account's models yet.</p>
        ) : (
          <div className="mt-1 flex flex-wrap gap-1.5">
            {choices.map((choice) => (
              <button
                key={choice.id}
                type="button"
                role="checkbox"
                aria-checked={choice.excluded}
                onClick={() =>
                  setDraft((d) => ({ ...d, excludedModels: d.excludedModels.includes(choice.id) ? d.excludedModels.filter((m) => m !== choice.id) : [...d.excludedModels, choice.id].sort() }))
                }
                className={cn("rounded-full border px-2 py-0.5 font-mono text-[11px]", choice.excluded ? "border-rose-500/60 bg-rose-500/10 text-rose-800 line-through dark:text-rose-200" : "border-border hover:border-primary")}
                title={choice.unlisted ? "Not in the account's current model list" : choice.excluded ? "Excluded: click to serve it again" : "Click to stop serving it from this account"}
              >
                {choice.id}
              </button>
            ))}
          </div>
        )}
      </div>
      <label className="mt-3 flex items-center gap-2 text-[12.5px]">
        <input type="checkbox" checked={!draft.disableCooling} onChange={(e) => setDraft((d) => ({ ...d, disableCooling: !e.target.checked }))} />
        Cool down after rate limits <span className="text-[11px] text-muted-foreground">(off: the proxy keeps retrying this account)</span>
      </label>

      {changes.length ? (
        <ul className="mt-2 space-y-0.5 text-[12px]">
          {changes.map((change) => (
            <li key={change.field}>
              {change.label}: <span className="text-muted-foreground">{change.from}</span> → <span className="text-primary">{change.to}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {errors.map((error) => (
        <p key={error} className="mt-1 text-[12px] text-rose-700 dark:text-rose-300">
          {error}
        </p>
      ))}
      <div className="mt-2 flex gap-2">
        <button type="button" className={BUTTON} disabled={!changes.length || saving} onClick={() => setDraft(base)}>
          Discard
        </button>
        <button
          type="button"
          className={PRIMARY}
          disabled={!patch || saving}
          data-testid="routing-save"
          onClick={async () => {
            if (!patch) return;
            setSaving(true);
            const answer = await controls.manage("credential_fields_set", { accountId: live.id, params: { fields: patch } });
            setSaving(false);
            if (answer.ok) {
              setSaved(patch);
              setNotice({ ok: true, text: "Sent. The values below are read back from the proxy's next heartbeat." });
            } else setNotice({ ok: false, text: `The proxy refused: ${answer.detail ?? "no answer"}` });
          }}
        >
          {saving ? "Saving…" : "Save routing"}
        </button>
      </div>
      <Notice notice={notice} />
      {saved ? <p className="mt-1 text-[11.5px] text-muted-foreground">{confirmed ? "Confirmed: the proxy reports the new values." : "Waiting for the proxy to report the new values…"}</p> : null}
    </Section>
  );
}
