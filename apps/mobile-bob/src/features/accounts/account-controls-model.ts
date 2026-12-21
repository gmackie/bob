import type { ProxyCredentialFieldsPatch, ProxyRoutingFieldsWire } from "@bob/ws";
import { routingDraftFrom, routingPatch } from "@bob/ws/accounts";
import type { FieldChange, ResetCreditView } from "@bob/ws/accounts";

/**
 * The phone's other account controls (2026-12-20 plan, Phase 5), owner-only:
 * priority and weight, and Codex reset credits. Proxy-wide strategy and
 * session affinity stay on the web.
 */

// ---------------------------------------------------------------------------
// Priority and weight.
// ---------------------------------------------------------------------------

export interface PriorityWeightDraft {
  priority: string;
  weight: string;
}

export function priorityWeightDraft(routing: ProxyRoutingFieldsWire | undefined): PriorityWeightDraft {
  const base = routingDraftFrom(routing);
  return { priority: base.priority, weight: base.weight };
}

/**
 * The credential_fields_set patch for a priority and weight edit: the web's
 * routing rules (routingPatch) with every other field left as the proxy has
 * it, so the patch names only what changed.
 */
export function priorityWeightPatch(
  routing: ProxyRoutingFieldsWire | undefined,
  draft: PriorityWeightDraft,
): { patch: ProxyCredentialFieldsPatch | null; changes: FieldChange[]; errors: string[] } {
  const base = routingDraftFrom(routing);
  return routingPatch(base, { ...base, priority: draft.priority, weight: draft.weight });
}

// ---------------------------------------------------------------------------
// Codex reset credits: listed on request, redeemed by hand only.
// ---------------------------------------------------------------------------

/** The word a person types before one credit is spent. Matches the web's. */
export const REDEEM_PHRASE = "redeem";

export interface CreditListing {
  available: number | null;
  credits: readonly ResetCreditView[];
}

export interface RedeemGate {
  /** A credit is known to be spendable. */
  usable: boolean;
  /** The Redeem button may be pressed. */
  canRedeem: boolean;
  hint?: string;
}

/**
 * Whether Redeem is open, by the web's rules: a usable credit must be known
 * (from the poller's record or a fresh check with Codex), the phrase must be
 * typed, and after a redeem every list is stale, so Redeem stays shut until
 * Codex is checked again. Nothing ever redeems on its own.
 */
export function redeemGate(input: {
  recorded: ReadonlyArray<{ usable: boolean }>;
  listing: CreditListing | null;
  /** A credit was redeemed since the last check with Codex. */
  spent: boolean;
  typed: string;
  busy: boolean;
}): RedeemGate {
  const { listing, spent } = input;
  // A fresh answer from Codex decides on its own; the poller's record is only
  // a guess until someone checks.
  const known = listing ? (listing.available ?? 0) > 0 || listing.credits.some((c) => c.redeemable) : input.recorded.some((c) => c.usable);
  const usable = !spent && known;
  const canRedeem = usable && !input.busy && input.typed.trim().toLowerCase() === REDEEM_PHRASE;
  if (spent) return { usable, canRedeem, hint: "One credit was just spent; check with Codex before spending another." };
  if (!usable) return { usable, canRedeem, hint: "No usable credit is known; check with Codex first." };
  return { usable, canRedeem };
}
