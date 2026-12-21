/**
 * The audit trail (2026-12-20 plan, Phase 4). Two logs meet here: control
 * actions from budget_account_events (who did what to which account) and the
 * budget policy's change log (the governor's levers). Each entry offers a
 * one-click revert to the value before wherever the log recorded it.
 */
import type { BudgetPolicy, PolicyFieldChange, ProxyCredentialFieldsPatch, ProxyRoutingChange } from "../index.js";
import { parseRoutingChange, policyChangeAccountId, providerLabel, revertPolicyFields } from "../index.js";

import { formatAgo, formatClock, safeText, type AccountEventWire } from "./accounts-model.js";
import { actorLabel, describeEvent, isRecord, valueText } from "./events-model.js";
import { revertFieldsPatch } from "./routing-model.js";

export interface BudgetPolicyChangeWire {
  id: number;
  changedBy: string | null;
  changedAt: string;
  note: string | null;
  changes: PolicyFieldChange[];
}

// ---------------------------------------------------------------------------
// Audit trail with reverts.
// ---------------------------------------------------------------------------

export type RevertAction =
  | { kind: "fields"; accountId: string; fields: ProxyCredentialFieldsPatch }
  | { kind: "control"; accountId: string; action: "enable" | "disable" }
  | { kind: "routing"; change: ProxyRoutingChange }
  | { kind: "policy"; changes: PolicyFieldChange[] };

export interface AuditEntry {
  id: string;
  at: string;
  whenLabel: string;
  agoLabel: string;
  who: string;
  /** "Claude · g…@example.com", "Proxy", "Budget policy" */
  target: string;
  what: string;
  detail?: string;
  failed: boolean;
  revert?: { action: RevertAction; label: string };
  /** Why there is no revert, when a change has none. */
  noRevert?: string;
}

const POLICY_FIELD_LABELS: Record<string, string> = {
  enforce: "Enforcement",
  mode: "Mode",
  modeUntil: "Mode until",
  boostFactor: "Boost",
  reservePct: "Interactive reserve",
  shortCeilingPct: "5-hour ceiling",
  landingPct: "Landing target",
  landingBufferHours: "Landing buffer",
  releaseWindowHours: "Reserve release",
  paceShape: "Pace shape",
  concurrencyCap: "Concurrency cap",
  perRunCostCapPct: "Per-run cost cap",
  unmeteredConcurrency: "Unmetered concurrency",
  tiers: "Surplus ladder",
  projectWeights: "Project weights",
  tzOffsetMinutes: "Time zone",
  staleAfterMinutes: "Stale meter after",
  staleMarginPct: "Stale margin",
};

/** One account's governor override, as a person reads it: "off for Bob · reserve 20%". */
export function describeAccountOverride(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length === 0) return "defaults";
  const parts: string[] = [];
  if (value.enabled === false) parts.push("off for Bob");
  if (typeof value.reservePct === "number") parts.push(`reserve ${value.reservePct}%`);
  if (typeof value.shortCeilingPct === "number") parts.push(`5h ceiling ${value.shortCeilingPct}%`);
  if (typeof value.landingPct === "number") parts.push(`landing ${value.landingPct}%`);
  return parts.join(" · ") || "defaults";
}

function describePolicyField(change: PolicyFieldChange, accountName: (accountId: string) => string): string {
  const accountId = policyChangeAccountId(change.path);
  if (accountId !== undefined) return `${accountName(accountId)}: ${describeAccountOverride(change.before)} → ${describeAccountOverride(change.after)}`;
  const label = POLICY_FIELD_LABELS[change.path] ?? change.path;
  const text = (v: unknown) => (isRecord(v) || Array.isArray(v) ? "changed" : valueText(v));
  return `${label}: ${text(change.before)} → ${text(change.after)}`;
}

export interface AuditInput {
  events: readonly AccountEventWire[];
  policyChanges: readonly BudgetPolicyChangeWire[];
  /** Display name for a runner account id (events and policy overrides). */
  accountName: (accountId: string | null, authIndex: string | null) => string;
  viewerId?: string | null;
  now: Date;
  /** Only this account (the account page): its events and its policy overrides. */
  accountId?: string;
}

/**
 * Control actions and policy changes, newest first. Only control events count
 * as changes: what the proxy did on its own is history, not an audit entry.
 */
export function buildAuditTrail(input: AuditInput): AuditEntry[] {
  const { now } = input;
  const controls = input.events.filter((e) => e.kind === "control" && (!input.accountId || e.accountId === input.accountId));
  const ordered = [...controls].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.id - a.id);

  const entries: AuditEntry[] = ordered.map((event, index) => {
    const line = describeEvent(event, now, input.viewerId);
    const after = isRecord(event.after) ? event.after : {};
    const action = typeof after.action === "string" ? after.action : "";
    const ok = after.ok !== false;
    const target = event.accountId || event.authIndex
      ? `${providerLabel(event.provider)} · ${input.accountName(event.accountId, event.authIndex)}`
      : "Proxy";
    const entry: AuditEntry = {
      id: line.id,
      at: event.occurredAt,
      whenLabel: line.whenLabel,
      agoLabel: line.agoLabel,
      who: line.actor,
      target,
      what: line.title,
      ...(line.detail ? { detail: line.detail } : {}),
      failed: !ok,
    };
    if (!ok) return { ...entry, noRevert: "The proxy refused it; nothing changed." };
    if (action === "credential_fields_set" && event.accountId) {
      const fields = revertFieldsPatch(isRecord(event.before) ? event.before : null);
      return fields ? { ...entry, revert: { action: { kind: "fields", accountId: event.accountId, fields }, label: "Put the fields back" } } : { ...entry, noRevert: "The value before was not recorded." };
    }
    if ((action === "enable" || action === "disable") && event.accountId) {
      const back = action === "enable" ? "disable" : "enable";
      return { ...entry, revert: { action: { kind: "control", accountId: event.accountId, action: back }, label: back === "enable" ? "Enable again" : "Disable again" } };
    }
    if (action === "routing_set") {
      const field = (["strategy", "sessionAffinity", "sessionAffinityTtl"] as const).find((f) => f in after);
      // The value before is the one the previous successful change of this field set.
      const previous = field
        ? ordered.slice(index + 1).find((e) => {
            const a = isRecord(e.after) ? e.after : {};
            return a.action === "routing_set" && a.ok !== false && field in a;
          })
        : undefined;
      const value = previous && field ? (previous.after as Record<string, unknown>)[field] : undefined;
      const change = field && value !== undefined ? parseRoutingChange({ field, value }) : undefined;
      return change?.ok
        ? { ...entry, revert: { action: { kind: "routing", change: change.value }, label: "Set it back" } }
        : { ...entry, noRevert: "The value before this change was not recorded." };
    }
    if (action === "client_pools_set") return { ...entry, noRevert: "Undo pool changes in the pools editor, which shows each pool before saving." };
    return entry;
  });

  const policy = input.policyChanges
    .map((change): AuditEntry | null => {
      const relevant = input.accountId ? change.changes.filter((c) => policyChangeAccountId(c.path) === input.accountId) : change.changes;
      if (relevant.length === 0) return null;
      const name = (accountId: string) => input.accountName(accountId, null);
      const lines = relevant.map((c) => describePolicyField(c, name));
      return {
        id: `policy-${change.id}`,
        at: change.changedAt,
        whenLabel: formatClock(change.changedAt, now),
        agoLabel: formatAgo(change.changedAt, now),
        who: actorLabel(change.changedBy, input.viewerId),
        target: "Budget policy",
        what: relevant.length === 1 ? lines[0]! : `Changed ${relevant.length} governor settings`,
        ...(relevant.length > 1 || change.note ? { detail: [relevant.length > 1 ? lines.join(" · ") : null, change.note ? `“${safeText(change.note, 160)}”` : null].filter(Boolean).join(" — ") } : {}),
        failed: false,
        revert: { action: { kind: "policy", changes: relevant }, label: "Revert" },
      };
    })
    .filter((e): e is AuditEntry => e !== null);

  return [...entries, ...policy].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** The policy a policy revert saves: the touched fields put back, everything later kept. */
export function policyRevert(live: BudgetPolicy, action: Extract<RevertAction, { kind: "policy" }>): BudgetPolicy {
  return revertPolicyFields(live, action.changes);
}
