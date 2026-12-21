import { describe, expect, it } from "vitest";
import type { QuotaPointWire } from "@bob/ws/accounts";
import { D, detail, event, FAKE_JWT, FAKE_TOKEN, H, iso, liveAccount, NOW, summary } from "@bob/ws/accounts/testing";

import { buildAccountScreen } from "./account-screen-model";

const point = (offsetMs: number, usedPercent: number, window = "weekly"): QuotaPointWire => ({ window, usedPercent, observedAt: iso(offsetMs), source: "poller" });

const history: QuotaPointWire[] = [
  point(-7 * D, 40),
  point(-3 * D, 50),
  point(-2 * H, 56),
  point(-5 * 60_000, 58),
  point(-30 * 60_000, 12, "5h"),
];

const input = {
  detail: detail(),
  history,
  events: [event({ id: 7, kind: "control", after: { action: "verify", ok: true } })],
  runs: [],
  models: ["claude-opus-5-5", "claude-haiku-5"],
  live: liveAccount(),
  range: "24h" as const,
  viewerId: "user-1",
  now: NOW,
};

describe("buildAccountScreen", () => {
  it("draws every quota window with a 24-hour and a weekly chart", () => {
    const screen = buildAccountScreen(input);
    const weekly = screen.windows.find((w) => w.window === "weekly");
    expect(weekly?.day.bars).toHaveLength(24);
    expect(weekly?.week.bars).toHaveLength(28);
    expect(weekly?.day.caption).toBe("peak 58% · 2 readings");
    // The week chart reads the whole week of history, the day chart only the last day.
    expect(weekly?.week.caption).toBe("peak 58% · 3 readings");
    // A week of readings is there, so the window compares with this time last week.
    expect(weekly?.weekOverWeek?.label).toBe("+18 pts vs this time last week");
    expect(screen.windows.map((w) => w.window)).toEqual(["weekly", "seven_day_fable", "5h"]);
  });

  it("carries the web's sections: usage, cooldowns, token lifecycle, timeline, models", () => {
    const screen = buildAccountScreen(input);
    expect(screen.identity.name).toBe("a…@example.com");
    expect(screen.usage.byModel.map((r) => r.key)).toEqual(["claude-opus-5-5", "claude-sonnet-5"]);
    expect(screen.usage.byCaller.map((r) => r.label)).toEqual(["Bob runs", "You and everyone else"]);
    expect(screen.lifecycle.find((r) => r.label === "Next refresh")?.value).toMatch(/^in 6h/);
    expect(screen.timeline[0]).toMatchObject({ title: "Verified the account", actor: "you" });
    expect(screen.models).toEqual([
      { id: "claude-haiku-5", excluded: true },
      { id: "claude-opus-5-5", excluded: false },
    ]);
    expect(screen.rangeLabel).toBe("the last 24 hours");
    expect(screen.liveNote).toBeUndefined();
  });

  it("lists the live heartbeat's cooldowns and says when the account is not in it", () => {
    const cooling = buildAccountScreen({
      ...input,
      live: liveAccount({ status: "cooldown", cooldowns: [{ scope: "model", model: "claude-opus-5-5", retryAt: iso(20 * 60_000), httpStatus: 429 }] }),
    });
    expect(cooling.cooldowns).toHaveLength(1);
    expect(cooling.cooldowns[0]?.scope).toBe("Model claude-opus-5-5");
    const gone = buildAccountScreen({ ...input, live: undefined });
    expect(gone.liveNote).toMatch(/Not in the latest heartbeat/);
  });

  it("never carries an email address or a token, wherever the proxy put one", () => {
    const leaky = buildAccountScreen({
      ...input,
      detail: detail({ account: summary({ label: "alice.smith@example.com", detail: `failed with ${FAKE_TOKEN}` }) }),
      events: [event({ id: 8, kind: "refresh_failed", detail: `Bearer ${FAKE_JWT} for alice.smith@example.com` })],
      live: liveAccount({ label: "alice.smith@example.com", token: { refreshError: { code: "invalid_grant", message: `token ${FAKE_TOKEN}` } } }),
      models: [FAKE_TOKEN],
    });
    const text = JSON.stringify(leaky);
    expect(text).not.toContain("alice.smith@");
    expect(text).not.toContain(FAKE_TOKEN);
    expect(text).not.toContain(FAKE_JWT);
    expect(leaky.identity.name).toBe("a…@example.com");
  });
});
