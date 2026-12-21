import { describe, expect, it } from "vitest";

import { accountAlertsFromEvents } from "./account-alerts";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const H = 3_600_000;

describe("account alerts", () => {
  it("turns the three push-worthy events into pushes that open the account page", () => {
    const alerts = accountAlertsFromEvents(
      [
        { kind: "quota_threshold", provider: "claude", label: "m…@example.com", accountId: "claude-m.json", authIndex: "00aa11bb22cc33dd", after: { window: "weekly", band: 95, usedPercent: 96.4, resetsAt: new Date(NOW.getTime() + 30 * H).toISOString() } },
        { kind: "token_expiring", provider: "codex", label: "Work", authIndex: "ffee", after: { expiresAt: new Date(NOW.getTime() + 5 * H).toISOString(), renewalState: "awaiting_first_renewal" } },
        { kind: "refresh_failed", provider: "kimi", label: "Kimi", after: { code: "invalid_grant" }, detail: "invalid_grant" },
        { kind: "cooldown_started", provider: "claude", label: "x" },
      ],
      NOW,
    );
    expect(alerts.map((a) => [a.type, a.title, a.href, a.url])).toEqual([
      ["proxy_quota_threshold", "Claude m…@example.com: 96% of the week used", "/providers/claude/accounts/00aa11bb22cc33dd", "/providers/claude/accounts/00aa11bb22cc33dd"],
      ["proxy_token_expiring", "Codex Work: token expires in 5 hours", "/providers/codex/accounts/ffee", "/providers/codex/accounts/ffee"],
      ["proxy_refresh_failed", "Kimi Kimi: token refresh failed", "/providers/kimi", "/providers/kimi"],
    ]);
    expect(alerts[0]?.body).toBe("Close to the weekly limit. It resets in 30 hours. The account page shows who is using it.");
    expect(alerts[2]?.body).toContain("(invalid_grant)");
  });

  it("never carries an address, even when a label arrives unmasked", () => {
    const [alert] = accountAlertsFromEvents([{ kind: "refresh_failed", provider: "claude", label: "real.person@example.com", after: { code: "token with spaces" } }], NOW);
    expect(JSON.stringify(alert)).not.toContain("real.person");
    expect(alert?.title).toBe("Claude r…@example.com: token refresh failed");
    // A code that is not a short code is left out rather than echoed.
    expect(alert?.body).toBe("The proxy could not refresh it. It retries on its own; if it keeps failing, sign in again from the account page.");
  });

  it("names a per-model weekly window and says when a renewal keeps failing", () => {
    const alerts = accountAlertsFromEvents(
      [
        { kind: "quota_threshold", provider: "claude", label: "A", after: { window: "claude-fable·weekly", band: 80, usedPercent: 81 } },
        { kind: "token_expiring", provider: "codex", label: "B", after: { expiresAt: new Date(NOW.getTime() + 20 * 60_000).toISOString(), renewalState: "retry_scheduled" } },
      ],
      NOW,
    );
    expect(alerts.map((a) => a.title)).toEqual(["Claude A: 81% of the claude-fable week used", "Codex B: token expires within the hour"]);
    expect(alerts[1]?.body).toMatch(/keeps failing to renew/);
  });
});
