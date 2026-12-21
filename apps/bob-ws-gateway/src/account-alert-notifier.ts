/**
 * Push the workspace owner about one proxy account: a weekly window past 80%
 * or 95%, an unrenewed token close to expiry, a failed refresh (2026-12-20
 * plan, Phase 5).
 *
 * Unlike the proxy-wide alerts (proxy-alert-notifier.ts), these keep no state
 * here. They come from the account-history events `ingestAccountStates` has
 * just committed, and those exist once per state change, so a repeat
 * heartbeat or a gateway restart pushes nothing new. A push that fails is
 * logged and not retried; the event stays on the account page either way.
 *
 * Delivery honours the owner's preferences through pushToUser's type gate.
 */

import { accountAlertsFromEvents, type AccountAlertEvent, type AccountAlertType } from "@bob/ws";

export interface AccountAlertNotifierOptions {
  push: (
    userId: string,
    notification: {
      title: string;
      body: string;
      data?: Record<string, unknown>;
      priority?: "high" | "default";
      type?: AccountAlertType;
    },
  ) => Promise<unknown>;
  ownerOf: (workspaceId: string) => Promise<string | null>;
  now?: () => Date;
}

export class AccountAlertNotifier {
  constructor(private readonly opts: AccountAlertNotifierOptions) {}

  async notify(workspaceId: string, events: readonly AccountAlertEvent[]): Promise<number> {
    const alerts = accountAlertsFromEvents(events, this.opts.now?.() ?? new Date());
    if (alerts.length === 0) return 0;
    const ownerId = await this.opts.ownerOf(workspaceId);
    if (!ownerId) return 0;
    let sent = 0;
    for (const alert of alerts) {
      try {
        await this.opts.push(ownerId, {
          title: alert.title,
          body: alert.body,
          // A quota crossing is worth knowing, not worth waking for.
          priority: alert.type === "proxy_quota_threshold" ? "default" : "high",
          type: alert.type,
          data: {
            type: "proxy.account_alert",
            alert: alert.type,
            provider: alert.provider,
            ...(alert.accountId ? { accountId: alert.accountId } : {}),
            ...(alert.authIndex ? { authIndex: alert.authIndex } : {}),
            workspaceId,
            // The phone routes a tap by `url`; the web by `href`. Same place.
            href: alert.href,
            url: alert.url,
          },
        });
        sent += 1;
      } catch (error) {
        console.error("[relay] account alert push failed:", error instanceof Error ? error.message : error);
      }
    }
    return sent;
  }
}
