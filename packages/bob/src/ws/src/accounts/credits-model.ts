/**
 * Codex reset credits (2026-12-20 plan, Phase 4). Two sources: the proxy
 * host's poller record (no upstream call) and, on request, Codex's own list
 * through the runner's fixed endpoint. Redeeming is manual only, behind a
 * confirmation; Bob never spends one on its own. Credit ids are never shown.
 */
import type { ProxyCreditObservationWire, ProxyResetCreditWire } from "../index.js";

import { formatAgo, formatDate, formatSpan, safeText } from "./accounts-model.js";

/**
 * Statuses that mean a credit can still be spent, matched as whole words.
 * The proxy's poller counts only "available"; Codex's own list may say any
 * of these. Everything else ("consumed", "redeemed", "not-returned", …) is
 * not usable, so a status like "unused" can never read as spent.
 */
const USABLE_STATUS = /^(available|active|unused|granted)$/i;

export interface ResetCreditView {
  status: string;
  expiresLabel: string;
  grantedLabel?: string;
  redeemable: boolean;
}

export function buildResetCredits(credits: readonly ProxyResetCreditWire[], now: Date): ResetCreditView[] {
  return [...credits]
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
    .map((credit) => {
      const expires = Date.parse(credit.expiresAt);
      const status = safeText(credit.status, 40) ?? "unknown";
      return {
        status,
        expiresLabel: expires > now.getTime() ? `expires ${formatDate(credit.expiresAt)} (in ${formatSpan(expires - now.getTime())})` : `expired ${formatDate(credit.expiresAt)}`,
        ...(credit.grantedAt ? { grantedLabel: `granted ${formatDate(credit.grantedAt)}` } : {}),
        redeemable: expires > now.getTime() && USABLE_STATUS.test(credit.status),
      };
    });
}

/** The poller's record of this account's reset credits (no upstream call), newest observation per credit. */
export function buildCreditHistory(credits: readonly ProxyCreditObservationWire[], now: Date): Array<{ key: string; status: string; expiresLabel: string; observedLabel: string; usable: boolean }> {
  const latest = new Map<string, ProxyCreditObservationWire>();
  for (const credit of credits) {
    const seen = latest.get(credit.credit);
    if (!seen || Date.parse(credit.observedAt) > Date.parse(seen.observedAt)) latest.set(credit.credit, credit);
  }
  return [...latest.values()]
    .sort((a, b) => Date.parse(a.expiresAt ?? "") - Date.parse(b.expiresAt ?? ""))
    .map((credit, i) => {
      const expires = credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN;
      return {
        key: `credit-${i}`,
        status: safeText(credit.status, 40) ?? "unknown",
        expiresLabel: Number.isFinite(expires) ? (expires > now.getTime() ? `expires ${formatDate(credit.expiresAt)} (in ${formatSpan(expires - now.getTime())})` : `expired ${formatDate(credit.expiresAt)}`) : "no expiry known",
        observedLabel: `seen ${formatAgo(credit.observedAt, now)}`,
        usable: credit.supported && credit.applicable !== false && USABLE_STATUS.test(credit.status) && (!Number.isFinite(expires) || expires > now.getTime()),
      };
    });
}
