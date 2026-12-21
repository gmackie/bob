/**
 * Pushes about one proxy account (2026-12-20 plan, Phase 5), built from the
 * account-history events the gateway has just written. The events are what
 * makes these once per state change: `diffAccountEventState` emits each only
 * when the state changes, and the state is stored in the same transaction, so
 * a repeat heartbeat or a gateway restart sends nothing new.
 *
 * - `quota_threshold`: a weekly window crossed 80% or 95%.
 * - `token_expiring`: an unrenewed token expires within a day.
 * - `refresh_failed`: the proxy could not refresh a token.
 *
 * Text carries the masked account label, the provider and short codes only:
 * never an address, a token or a credit id.
 */

import { providerLabel } from "./proxy-panel-model";

export type AccountAlertType = "proxy_quota_threshold" | "proxy_token_expiring" | "proxy_refresh_failed";

export const ACCOUNT_ALERT_TYPE: Readonly<Record<string, AccountAlertType>> = {
  quota_threshold: "proxy_quota_threshold",
  token_expiring: "proxy_token_expiring",
  refresh_failed: "proxy_refresh_failed",
};

/** What the gateway knows about one written event. */
export interface AccountAlertEvent {
  kind: string;
  provider: string;
  label: string;
  accountId?: string | null;
  authIndex?: string | null;
  after?: Record<string, unknown> | null;
  detail?: string | null;
}

export interface AccountAlert {
  type: AccountAlertType;
  provider: string;
  accountId?: string;
  authIndex?: string;
  title: string;
  body: string;
  /** Where a tap goes on the web: the account page when the account has an index. */
  href: string;
  /** Where a tap goes on the phone: the same account screen (the provider's without an index). */
  url: string;
}

const ADDRESS = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
/** Labels arrive masked from the runner; mask again in case one did not. */
const masked = (text: string) => text.replace(ADDRESS, "$1…@$2").slice(0, 80);
const code = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,60}$/.test(value) ? value : undefined);

function hoursUntil(iso: unknown, now: Date): number | undefined {
  const at = typeof iso === "string" ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) ? Math.max(0, Math.round((at - now.getTime()) / 3_600_000)) : undefined;
}

function span(hours: number): string {
  if (hours < 1) return "within the hour";
  if (hours < 48) return `in ${hours} hour${hours === 1 ? "" : "s"}`;
  return `in ${Math.round(hours / 24)} days`;
}

/** "the week", or "the claude-fable week" for a per-model meter. */
function windowName(key: unknown): string {
  if (typeof key !== "string" || key === "weekly") return "the week";
  const [model] = key.split("·");
  return model && model !== key ? `the ${masked(model)} week` : "the week";
}

export function accountAlertsFromEvents(events: readonly AccountAlertEvent[], now = new Date()): AccountAlert[] {
  const alerts: AccountAlert[] = [];
  for (const event of events) {
    const type = ACCOUNT_ALERT_TYPE[event.kind];
    if (!type) continue;
    const provider = providerLabel(event.provider);
    const who = `${provider} ${masked(event.label || "account")}`;
    const authIndex = event.authIndex ?? undefined;
    const providerPath = `/providers/${encodeURIComponent(event.provider)}`;
    const href = authIndex ? `${providerPath}/accounts/${encodeURIComponent(authIndex)}` : providerPath;
    const url = href;
    const base = { type, provider: event.provider, ...(event.accountId ? { accountId: event.accountId } : {}), ...(authIndex ? { authIndex } : {}), href, url };
    const after = event.after ?? {};

    if (event.kind === "quota_threshold") {
      const band = typeof after.band === "number" ? after.band : undefined;
      if (!band) continue;
      const used = typeof after.usedPercent === "number" ? Math.round(after.usedPercent) : band;
      const reset = hoursUntil(after.resetsAt, now);
      alerts.push({
        ...base,
        title: `${who}: ${used}% of ${windowName(after.window)} used`,
        body: `${band >= 95 ? "Close to the weekly limit." : "Past 80% of the weekly window."}${reset !== undefined ? ` It resets ${span(reset)}.` : ""} The account page shows who is using it.`,
      });
    } else if (event.kind === "token_expiring") {
      const left = hoursUntil(after.expiresAt, now);
      const retrying = after.renewalState === "retry_scheduled";
      alerts.push({
        ...base,
        title: `${who}: token expires ${left !== undefined ? span(left) : "within a day"}`,
        body: retrying
          ? "The proxy keeps failing to renew it. Sign in again from the account page before it expires."
          : "The proxy has not renewed this token yet. If it cannot, the account stops at expiry; signing in again from the account page avoids that.",
      });
    } else {
      const failure = code(after.code) ?? code(event.detail);
      alerts.push({
        ...base,
        title: `${who}: token refresh failed`,
        body: `The proxy could not refresh it${failure ? ` (${failure})` : ""}. It retries on its own; if it keeps failing, sign in again from the account page.`,
      });
    }
  }
  return alerts;
}
