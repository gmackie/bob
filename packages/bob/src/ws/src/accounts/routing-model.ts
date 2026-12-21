/**
 * Routing controls (2026-12-20 plan, Phase 4).
 *
 * - The routing card on an account page: priority, weight, note, excluded
 *   models (chosen from the models the account serves) and the cooling
 *   switch, sent as `credential_fields_set` with only what changed.
 * - Proxy-wide routing on the providers index: strategy, session affinity and
 *   its time-to-live, one `routing_set` per field, each carrying the ETag the
 *   last answer gave. It affects every request, so saving takes a typed
 *   confirmation.
 */
import type { ProxyCredentialFieldsPatch, ProxyRoutingChange, ProxyRoutingFieldsWire, ProxyRoutingWire } from "../index.js";
import { parseCredentialFieldsPatch, parseRoutingChange, PROXY_ROUTING_STRATEGIES } from "../index.js";

import { safeText } from "./accounts-model.js";

// ---------------------------------------------------------------------------
// Per-account routing fields.
// ---------------------------------------------------------------------------

export interface RoutingDraft {
  /** Text as typed; empty means "no override". */
  priority: string;
  weight: string;
  note: string;
  excludedModels: string[];
  disableCooling: boolean;
}

export function routingDraftFrom(routing: ProxyRoutingFieldsWire | undefined): RoutingDraft {
  return {
    priority: typeof routing?.priority === "number" ? String(routing.priority) : "",
    weight: typeof routing?.weight === "number" ? String(routing.weight) : "",
    note: routing?.note ?? "",
    excludedModels: [...(routing?.excludedModels ?? [])].sort(),
    disableCooling: routing?.disableCooling === true,
  };
}

export interface FieldChange {
  field: keyof RoutingDraft;
  label: string;
  from: string;
  to: string;
}

const FIELD_LABELS: Record<keyof RoutingDraft, string> = {
  priority: "Priority",
  weight: "Weight",
  note: "Note",
  excludedModels: "Excluded models",
  disableCooling: "Cooling",
};

const show = (field: keyof RoutingDraft, value: unknown): string => {
  if (field === "disableCooling") return value ? "off" : "on";
  if (field === "excludedModels") return Array.isArray(value) && value.length ? value.join(", ") : "none";
  if (value === "" || value === null || value === undefined) return "unset";
  return safeText(String(value), 80) ?? "unset";
};

/**
 * The patch that turns `live` into `draft`, the changes it makes, and what is
 * wrong with the draft. An emptied field clears the override (null).
 */
export function routingPatch(live: RoutingDraft, draft: RoutingDraft): { patch: ProxyCredentialFieldsPatch | null; changes: FieldChange[]; errors: string[] } {
  const errors: string[] = [];
  const raw: Record<string, unknown> = {};
  const changes: FieldChange[] = [];
  const note = (field: keyof RoutingDraft) => changes.push({ field, label: FIELD_LABELS[field], from: show(field, live[field]), to: show(field, draft[field]) });

  if (draft.priority.trim() !== live.priority.trim()) {
    const text = draft.priority.trim();
    if (text === "") raw.priority = null;
    else if (/^-?\d{1,7}$/.test(text)) raw.priority = Number(text);
    else errors.push("Priority is a whole number (higher is tried first).");
    note("priority");
  }
  if (draft.weight.trim() !== live.weight.trim()) {
    const text = draft.weight.trim();
    if (text === "") raw.weight = null;
    else if (/^\d{1,7}(?:\.\d+)?$/.test(text)) raw.weight = Number(text);
    else errors.push("Weight is a number of 0 or more.");
    note("weight");
  }
  if (draft.note !== live.note) {
    if (draft.note.length > 500) errors.push("A note is at most 500 characters.");
    raw.note = draft.note.trim() === "" ? null : draft.note;
    note("note");
  }
  const excluded = [...new Set(draft.excludedModels)].sort();
  if (JSON.stringify(excluded) !== JSON.stringify([...live.excludedModels].sort())) {
    raw.excludedModels = excluded.length ? excluded : null;
    note("excludedModels");
  }
  if (draft.disableCooling !== live.disableCooling) {
    raw.disableCooling = draft.disableCooling;
    note("disableCooling");
  }
  if (changes.length === 0 || errors.length) return { patch: null, changes, errors };
  const parsed = parseCredentialFieldsPatch(raw);
  if (!parsed.ok) return { patch: null, changes, errors: [parsed.error] };
  return { patch: parsed.value, changes, errors };
}

/** The patch that puts an account's fields back to the values an audit row recorded before a change. */
export function revertFieldsPatch(before: Record<string, unknown> | null | undefined): ProxyCredentialFieldsPatch | null {
  if (!before) return null;
  const raw: Record<string, unknown> = {};
  for (const key of ["priority", "weight", "note", "excludedModels", "disableCooling"] as const) {
    if (key in before) raw[key] = before[key] ?? null;
  }
  const parsed = parseCredentialFieldsPatch(raw);
  return parsed.ok ? parsed.value : null;
}

export interface ModelChoice {
  id: string;
  excluded: boolean;
  /** Excluded by a pattern or a model the account no longer lists. */
  unlisted: boolean;
}

/** The models to pick exclusions from: what the account serves, plus anything already excluded. */
export function modelChoices(models: readonly string[], excluded: readonly string[]): ModelChoice[] {
  const listed = new Set(models);
  const ids = [...new Set([...models, ...excluded])].sort();
  return ids.map((id) => ({ id, excluded: excluded.includes(id), unlisted: !listed.has(id) }));
}

// ---------------------------------------------------------------------------
// Proxy-wide routing.
// ---------------------------------------------------------------------------

export const STRATEGY_COPY: Record<(typeof PROXY_ROUTING_STRATEGIES)[number], { label: string; explain: string }> = {
  "round-robin": {
    label: "Round-robin",
    explain: "Takes turns across a provider's ready accounts, one request each. Priority still picks which accounts are in the first round.",
  },
  "weighted-round-robin": {
    label: "Weighted",
    explain: "Takes turns in proportion to each account's weight: an account with weight 3 gets three requests for every one an account with weight 1 gets.",
  },
  "fill-first": {
    label: "Fill first",
    explain: "Uses the highest-priority account until it cools down or runs out, then the next. Good for burning one subscription before touching another.",
  },
};

export const AFFINITY_EXPLAIN =
  "Session affinity keeps a conversation on the account that started it, so the provider's prompt cache stays warm. A binding is dropped after the time-to-live passes with no request, or when its account stops serving.";

/** The phrase a person types to save a proxy-wide change. */
export const ROUTING_CONFIRM_PHRASE = "change routing";

export function confirmationMatches(typed: string): boolean {
  return typed.trim().toLowerCase() === ROUTING_CONFIRM_PHRASE;
}

export interface ProxyRoutingDraft {
  strategy: string;
  sessionAffinity: boolean;
  sessionAffinityTtl: string;
}

export function proxyRoutingDraft(live: ProxyRoutingWire): ProxyRoutingDraft {
  return { strategy: live.strategy ?? "round-robin", sessionAffinity: live.sessionAffinity === true, sessionAffinityTtl: live.sessionAffinityTtl ?? "" };
}

/** One routing_set per changed field, in a fixed order; plus what is wrong with the draft. */
export function proxyRoutingChanges(live: ProxyRoutingWire, draft: ProxyRoutingDraft): { changes: ProxyRoutingChange[]; lines: string[]; errors: string[] } {
  const base = proxyRoutingDraft(live);
  const changes: ProxyRoutingChange[] = [];
  const lines: string[] = [];
  const errors: string[] = [];
  const add = (raw: unknown, line: string) => {
    const parsed = parseRoutingChange(raw);
    if (parsed.ok) {
      changes.push(parsed.value);
      lines.push(line);
    } else errors.push(parsed.error);
  };
  if (draft.strategy !== base.strategy) add({ field: "strategy", value: draft.strategy }, `Strategy: ${labelFor(base.strategy)} → ${labelFor(draft.strategy)}`);
  if (draft.sessionAffinity !== base.sessionAffinity) add({ field: "sessionAffinity", value: draft.sessionAffinity }, `Session affinity: ${base.sessionAffinity ? "on" : "off"} → ${draft.sessionAffinity ? "on" : "off"}`);
  if (draft.sessionAffinityTtl.trim() !== base.sessionAffinityTtl && draft.sessionAffinityTtl.trim() !== "") {
    add({ field: "sessionAffinityTtl", value: draft.sessionAffinityTtl.trim() }, `Binding time-to-live: ${base.sessionAffinityTtl || "default"} → ${draft.sessionAffinityTtl.trim()}`);
  }
  return { changes, lines, errors };
}

function labelFor(strategy: string): string {
  return (STRATEGY_COPY as Record<string, { label: string }>)[strategy]?.label ?? strategy;
}

/** After a 412: what the proxy has now that differs from what the page showed. */
export function describeRoutingConflict(seen: ProxyRoutingWire, current: ProxyRoutingWire): string[] {
  const out: string[] = [];
  if ((seen.strategy ?? null) !== (current.strategy ?? null)) out.push(`Strategy is now ${labelFor(current.strategy ?? "round-robin")} (you saw ${labelFor(seen.strategy ?? "round-robin")})`);
  if ((seen.sessionAffinity ?? null) !== (current.sessionAffinity ?? null)) out.push(`Session affinity is now ${current.sessionAffinity ? "on" : "off"}`);
  if ((seen.sessionAffinityTtl ?? null) !== (current.sessionAffinityTtl ?? null)) out.push(`Binding time-to-live is now ${current.sessionAffinityTtl ?? "the default"}`);
  return out.length ? out : ["Another setting in the proxy's config changed; nothing you see here moved."];
}

/**
 * Whether the proxy's heartbeat shows a saved patch: every field it set now
 * reads back with that value (null meaning unset). Values are read back from
 * the next heartbeat, not assumed from the save's answer.
 */
export function patchConfirmed(routing: ProxyRoutingFieldsWire | undefined, patch: ProxyCredentialFieldsPatch): boolean {
  const live = routing ?? {};
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  if ("priority" in patch && !same(live.priority, patch.priority)) return false;
  if ("weight" in patch && !same(live.weight, patch.weight)) return false;
  if ("note" in patch && !same(live.note || null, patch.note)) return false;
  if ("excludedModels" in patch && !same([...(live.excludedModels ?? [])].sort(), [...(patch.excludedModels ?? [])].sort())) return false;
  if ("disableCooling" in patch && Boolean(live.disableCooling) !== Boolean(patch.disableCooling)) return false;
  return true;
}
