/**
 * The presentation model for the notification matrix.
 *
 * Kept separate from the screen so the rules are testable without a React
 * Native runtime — the interesting behaviour is which switch reads as on,
 * what a person's current settings summarise to, and when a control should be
 * disabled because a master switch has vetoed the whole channel.
 */
import { describe, expect, it } from "vitest";

import {
  buildNotificationMatrix,
  summariseNotificationPreferences,
} from "./notification-matrix-model";

const allOn = { push: true, email: true };

describe("buildNotificationMatrix", () => {
  it("renders every type in a stable, meaningful order", () => {
    // Blocking events first: the two a person must act on lead the screen
    // rather than being buried under routine chatter.
    const rows = buildNotificationMatrix({ masters: allOn, overrides: {} });

    expect(rows.map((r) => r.type)).toEqual([
      "work_item_needs_input",
      "work_item_review_ready",
      "sdlc_waiting_input",
      "sdlc_review",
      "sdlc_failed",
      "daily_plan_ready",
      "daily_review_ready",
      "proxy_unreachable",
      "provider_no_ready_accounts",
      "proxy_account_needs_sign_in",
      "proxy_pool_unavailable",
      "proxy_token_expiring",
      "proxy_refresh_failed",
      "proxy_quota_threshold",
      "budget_projected_miss",
      "budget_reserve_breach",
      "work_item_assigned",
      "work_item_commented",
      "task_completed",
      "batch_completed",
    ]);
  });

  it("gives every row a human label rather than the enum value", () => {
    const rows = buildNotificationMatrix({ masters: allOn, overrides: {} });

    expect(rows[0]?.label).toBe("Needs input");
    expect(rows.every((r) => !r.label.includes("_"))).toBe(true);
  });

  it("shows defaults when a person has expressed no opinion", () => {
    const rows = buildNotificationMatrix({ masters: allOn, overrides: {} });
    const needsInput = rows.find((r) => r.type === "work_item_needs_input");
    if (!needsInput) throw new Error("Expected fixture row");
    const completed = rows.find((r) => r.type === "task_completed");
    if (!completed) throw new Error("Expected fixture row");

    expect(needsInput.channels.push.enabled).toBe(true);
    expect(completed.channels.push.enabled).toBe(false);
    // In-app is on for everything: it is the record, not an interruption.
    expect(rows.every((r) => r.channels.in_app.enabled)).toBe(true);
  });

  it("shows an override over the default", () => {
    const rows = buildNotificationMatrix({
      masters: allOn,
      overrides: { task_completed: { push: true } },
    });

    expect(rows.find((r) => r.type === "task_completed")?.channels.push.enabled).toBe(true);
  });

  it("disables a channel's switches when its master is off, without losing the stored value", () => {
    // The master switch is a veto, so the row must LOOK inert — but the
    // person's per-type choice is still theirs, and comes back when they
    // re-enable the channel.
    const rows = buildNotificationMatrix({
      masters: { push: false, email: true },
      overrides: { work_item_needs_input: { push: true } },
    });
    const row = rows.find((r) => r.type === "work_item_needs_input");
    if (!row) throw new Error("Expected fixture row");

    expect(row.channels.push.disabled).toBe(true);
    expect(row.channels.push.enabled).toBe(true);
    expect(row.channels.email.disabled).toBe(false);
  });

  it("never disables in-app, which no master switch governs", () => {
    const rows = buildNotificationMatrix({
      masters: { push: false, email: false },
      overrides: {},
    });

    expect(rows.every((r) => !r.channels.in_app.disabled)).toBe(true);
  });
});

describe("summariseNotificationPreferences", () => {
  it("summarises the default posture in the operator's terms", () => {
    // This string is the settings-index subtitle; it has to be true at a
    // glance, not a count of switches.
    expect(summariseNotificationPreferences({ masters: allOn, overrides: {} })).toBe(
      "Blocking events only",
    );
  });

  it("says everything when every type pushes", () => {
    expect(
      summariseNotificationPreferences({
        masters: allOn,
        overrides: {
          work_item_assigned: { push: true },
          work_item_commented: { push: true },
          task_completed: { push: true },
          batch_completed: { push: true },
        },
      }),
    ).toBe("All events");
  });

  it("says push is off when the master switch is off, whatever the rows say", () => {
    expect(
      summariseNotificationPreferences({
        masters: { push: false, email: false },
        overrides: { work_item_needs_input: { push: true } },
      }),
    ).toBe("Push off");
  });

  it("counts a custom selection rather than mislabelling it", () => {
    expect(
      summariseNotificationPreferences({
        masters: allOn,
        overrides: { work_item_needs_input: { push: false } },
      }),
      // Sixteen types push by default (six, the proxy sign-in alert, the four
      // provider-account alerts, the two budget alerts and the three SDLC
      // alerts); turning one off leaves fifteen.
    ).toBe("15 events");
  });
});

describe("notification matrix — proxy outages", () => {
  it("lists the two proxy events after the agent-blocking ones, with plain labels", () => {
    const rows = buildNotificationMatrix({ overrides: {}, masters: { push: true, email: true } });
    const keys = rows.map((row) => row.type);
    expect(keys.indexOf("proxy_unreachable")).toBeGreaterThan(keys.indexOf("work_item_review_ready"));
    expect(keys.indexOf("provider_no_ready_accounts")).toBe(keys.indexOf("proxy_unreachable") + 1);
    const unreachable = rows.find((row) => row.type === "proxy_unreachable");
    expect(unreachable?.label).toBe("Proxy unreachable");
    expect(unreachable?.hint).toMatch(/inference proxy/i);
  });
});
