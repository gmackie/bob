import { describe, expect, it } from "vitest";

import { actorLabel, describeEvent } from "../events-model.js";
import { event } from "./events.js";
import { FAKE_TOKEN, iso, NOW } from "./fixtures.js";

describe("timeline", () => {
  it("describes what happened, and who did it", () => {
    expect(describeEvent(event({ kind: "cooldown_started", actor: null, after: { scope: "model", model: "claude-opus-5-5", httpStatus: 429, retryAt: iso(600_000) } }), NOW)).toMatchObject({
      title: "Cooling down on claude-opus-5-5 (HTTP 429)",
      actor: "the proxy",
      tone: "warn",
    });
    expect(describeEvent(event({ after: { action: "credential_fields_set", ok: true, priority: 9 }, before: { priority: 5 } }), NOW, "user-1")).toMatchObject({
      title: "Changed routing fields",
      detail: "priority 5 → 9",
      actor: "you",
    });
    expect(describeEvent(event({ after: { action: "disable", ok: false }, detail: "not found" }), NOW).detail).toBe("refused: not found");
    expect(actorLabel("user-2", "user-1")).toBe("an owner");
  });

  it("names the pushes' events: a weekly threshold and an expiring token", () => {
    expect(describeEvent(event({ kind: "quota_threshold", actor: null, after: { window: "weekly", band: 95, usedPercent: 96.4 } }), NOW)).toMatchObject({ title: "Passed 95% of the week", detail: "96% used", tone: "bad" });
    expect(describeEvent(event({ kind: "quota_threshold", actor: null, after: { window: "claude-fable·weekly", band: 80, usedPercent: 81 } }), NOW).title).toBe("Passed 80% of the week (claude-fable)");
    expect(describeEvent(event({ kind: "token_expiring", actor: null, after: { expiresAt: iso(5 * 3_600_000) } }), NOW)).toMatchObject({ title: "Token expires soon without a renewal", tone: "warn" });
  });

  it("never renders a token or an address that slipped into an event", () => {
    const line = describeEvent(event({ kind: "refresh_failed", actor: null, after: { code: "invalid_grant" }, detail: `owner@example.com ${FAKE_TOKEN}` }), NOW);
    const text = JSON.stringify(line);
    expect(text).not.toContain(FAKE_TOKEN);
    expect(text).not.toContain("owner@example.com");
  });
});
