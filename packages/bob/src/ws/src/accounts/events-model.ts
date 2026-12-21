/**
 * Account history as a timeline (2026-12-20 plan, Phase 3): one line per
 * budget_account_events row, what the proxy did on its own and every control
 * action taken from Bob, with who took it. Free text passes through safeText.
 */
import { formatAgo, formatClock, safeText, type AccountEventWire } from "./accounts-model.js";

// ---------------------------------------------------------------------------
// One event as a line.
// ---------------------------------------------------------------------------

const ACTION_LABELS: Record<string, string> = {
  refresh: "Refreshed the token",
  verify: "Verified the account",
  enable: "Enabled the account",
  disable: "Disabled the account",
  reset_cooldown: "Cleared its cooldowns",
  remove: "Removed the account from the proxy",
  test: "Tested the proxy connection",
  credential_fields_set: "Changed routing fields",
  client_pools_set: "Changed the client pools",
  routing_set: "Changed proxy routing",
  session_affinity_release: "Released its session bindings",
  reset_credit_redeem: "Redeemed a Codex reset credit",
  sign_in: "Signed the account in",
};

const FIELD_NAMES: Record<string, string> = {
  priority: "priority",
  weight: "weight",
  note: "note",
  excludedModels: "excluded models",
  disableCooling: "cooling off",
  strategy: "strategy",
  sessionAffinity: "session affinity",
  sessionAffinityTtl: "binding time-to-live",
};

export const valueText = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "unset";
  if (Array.isArray(value)) return value.length ? value.map((v) => safeText(String(v), 60)).join(", ") : "none";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return safeText(String(value), 60) ?? "unset";
};

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export type EventTone = "ok" | "warn" | "bad" | "info";

export interface EventLine {
  id: string;
  at: string;
  whenLabel: string;
  agoLabel: string;
  title: string;
  detail?: string;
  actor: string;
  tone: EventTone;
}

/** "you" for the viewer, "an owner" for another person, "the proxy" when nobody acted. */
export function actorLabel(actor: string | null | undefined, viewerId?: string | null): string {
  if (!actor) return "the proxy";
  if (viewerId && actor === viewerId) return "you";
  return "an owner";
}

export function describeEvent(event: AccountEventWire, now: Date, viewerId?: string | null): EventLine {
  const before = isRecord(event.before) ? event.before : {};
  const after = isRecord(event.after) ? event.after : {};
  let title: string;
  let detail: string | undefined;
  let tone: EventTone = "info";
  switch (event.kind) {
    case "added":
      title = "Account added to the proxy";
      tone = "ok";
      break;
    case "status":
      title = `Status ${valueText(before.status)} → ${valueText(after.status)}`;
      tone = after.status === "ready" ? "ok" : after.status === "error" ? "bad" : "warn";
      break;
    case "disabled":
      title = "Disabled";
      tone = "warn";
      break;
    case "enabled":
      title = "Enabled";
      tone = "ok";
      break;
    case "cooldown_started": {
      const model = safeText(after.model, 60);
      const http = typeof after.httpStatus === "number" ? ` (HTTP ${after.httpStatus})` : "";
      title = `Cooling down${model ? ` on ${model}` : ""}${http}`;
      detail = typeof after.retryAt === "string" ? `until ${formatClock(after.retryAt, now)}` : undefined;
      tone = "warn";
      break;
    }
    case "cooldown_cleared": {
      const model = safeText(before.model, 60);
      title = `Cooldown lifted${model ? ` on ${model}` : ""}`;
      tone = "ok";
      break;
    }
    case "refreshed":
      title = "Token refreshed";
      tone = "ok";
      break;
    case "refresh_failed":
      title = `Token refresh failed${typeof after.code === "string" ? ` (${safeText(after.code, 40)})` : ""}`;
      tone = "bad";
      break;
    case "sign_in_required":
      title = "Needs a fresh sign-in";
      tone = "bad";
      break;
    case "signed_in":
      title = "Signed in again";
      tone = "ok";
      break;
    case "quota_threshold": {
      // Written by the gateway when a weekly window passes 80% or 95% (a push goes with it).
      const band = typeof after.band === "number" ? after.band : undefined;
      const used = typeof after.usedPercent === "number" ? Math.round(after.usedPercent) : band;
      const window = typeof after.window === "string" && after.window !== "weekly" ? ` (${safeText(after.window.split("·")[0], 40)})` : "";
      title = band ? `Passed ${band}% of the week${window}` : "Weekly quota threshold";
      detail = used !== undefined ? `${used}% used${typeof after.resetsAt === "string" ? `; resets ${formatClock(after.resetsAt, now)}` : ""}` : undefined;
      tone = band && band >= 95 ? "bad" : "warn";
      break;
    }
    case "token_expiring":
      title = "Token expires soon without a renewal";
      detail = typeof after.expiresAt === "string" ? `expires ${formatClock(after.expiresAt, now)}` : undefined;
      tone = "warn";
      break;
    case "control": {
      const action = typeof after.action === "string" ? after.action : "control";
      title = ACTION_LABELS[action] ?? `Ran ${safeText(action, 40)}`;
      const changes = Object.keys(FIELD_NAMES)
        .filter((key) => key in after)
        .map((key) => (key in before ? `${FIELD_NAMES[key]} ${valueText(before[key])} → ${valueText(after[key])}` : `${FIELD_NAMES[key]} ${valueText(after[key])}`));
      if (typeof after.removed === "number") changes.push(`${after.removed} binding${after.removed === 1 ? "" : "s"} released`);
      if (Array.isArray(after.pools)) changes.push(`${after.pools.length} pool${after.pools.length === 1 ? "" : "s"}`);
      if (after.ok === false) {
        tone = "bad";
        detail = `refused${event.detail && event.detail !== action ? `: ${safeText(event.detail, 160)}` : ""}`;
      } else {
        tone = "info";
        detail = changes.join(" · ") || undefined;
      }
      break;
    }
    default:
      title = safeText(event.kind, 40) ?? "Event";
  }
  if (!detail && event.detail && event.kind !== "control") detail = safeText(event.detail, 160);
  return {
    id: `event-${event.id}`,
    at: event.occurredAt,
    whenLabel: formatClock(event.occurredAt, now),
    agoLabel: formatAgo(event.occurredAt, now),
    title,
    ...(detail ? { detail } : {}),
    actor: actorLabel(event.actor, viewerId),
    tone,
  };
}
