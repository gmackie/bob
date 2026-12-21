import { describe, expect, it } from "vitest";
import { buildCreditHistory, buildResetCredits, patchConfirmed } from "@bob/ws/accounts";
import { D, iso, liveAccount, NOW } from "@bob/ws/accounts/testing";

import { priorityWeightDraft, priorityWeightPatch, redeemGate, REDEEM_PHRASE } from "./account-controls-model";

describe("priority and weight", () => {
  const routing = liveAccount().routing;

  it("starts from what the proxy reports", () => {
    expect(priorityWeightDraft(routing)).toEqual({ priority: "5", weight: "2" });
    expect(priorityWeightDraft(undefined)).toEqual({ priority: "", weight: "" });
  });

  it("sends only the fields that changed, never the note or exclusions", () => {
    const { patch, changes, errors } = priorityWeightPatch(routing, { priority: "9", weight: "2" });
    expect(errors).toEqual([]);
    expect(patch).toEqual({ priority: 9 });
    expect(changes).toEqual([{ field: "priority", label: "Priority", from: "5", to: "9" }]);
  });

  it("clears an override when emptied, and rejects what is not a number", () => {
    expect(priorityWeightPatch(routing, { priority: "5", weight: "" }).patch).toEqual({ weight: null });
    const bad = priorityWeightPatch(routing, { priority: "high", weight: "-1" });
    expect(bad.patch).toBeNull();
    expect(bad.errors).toEqual(["Priority is a whole number (higher is tried first).", "Weight is a number of 0 or more."]);
    expect(priorityWeightPatch(routing, { priority: "5", weight: "2" }).patch).toBeNull();
  });

  it("is confirmed only once the heartbeat reads the new value back", () => {
    const { patch } = priorityWeightPatch(routing, { priority: "9", weight: "2" });
    expect(patch && patchConfirmed(routing, patch)).toBe(false);
    expect(patch && patchConfirmed({ ...routing, priority: 9 }, patch)).toBe(true);
  });
});

describe("redeemGate", () => {
  const CREDIT_ID = "credit-id-7f3a9c";
  const usableRecord = buildCreditHistory([{ authIndex: "0123456789abcdef", provider: "codex", credit: CREDIT_ID, status: "available", supported: true, applicable: true, expiresAt: iso(3 * D), observedAt: iso(-60_000) }], NOW);
  const spentRecord = buildCreditHistory([{ authIndex: "0123456789abcdef", provider: "codex", credit: CREDIT_ID, status: "redeemed", supported: true, applicable: true, expiresAt: iso(3 * D), observedAt: iso(-60_000) }], NOW);
  const listing = { available: 1, credits: buildResetCredits([{ id: CREDIT_ID, status: "available", expiresAt: iso(3 * D) }], NOW) };

  it("opens only for a known usable credit and the typed phrase", () => {
    expect(REDEEM_PHRASE).toBe("redeem");
    expect(redeemGate({ recorded: usableRecord, listing: null, spent: false, typed: "", busy: false })).toEqual({ usable: true, canRedeem: false });
    expect(redeemGate({ recorded: usableRecord, listing: null, spent: false, typed: " Redeem ", busy: false }).canRedeem).toBe(true);
    expect(redeemGate({ recorded: usableRecord, listing: null, spent: false, typed: "redeem", busy: true }).canRedeem).toBe(false);
    expect(redeemGate({ recorded: usableRecord, listing: null, spent: false, typed: "yes", busy: false }).canRedeem).toBe(false);
  });

  it("stays shut with no usable credit known, typed phrase or not", () => {
    const gate = redeemGate({ recorded: spentRecord, listing: null, spent: false, typed: "redeem", busy: false });
    expect(gate).toEqual({ usable: false, canRedeem: false, hint: "No usable credit is known; check with Codex first." });
    expect(redeemGate({ recorded: [], listing, spent: false, typed: "redeem", busy: false }).canRedeem).toBe(true);
  });

  it("trusts a fresh check with Codex over the poller's older record", () => {
    const none = { available: 0, credits: [] };
    expect(redeemGate({ recorded: usableRecord, listing: none, spent: false, typed: "redeem", busy: false }).canRedeem).toBe(false);
  });

  it("holds Redeem after a redeem until Codex is checked again", () => {
    const gate = redeemGate({ recorded: usableRecord, listing, spent: true, typed: "redeem", busy: false });
    expect(gate.canRedeem).toBe(false);
    expect(gate.hint).toBe("One credit was just spent; check with Codex before spending another.");
  });

  it("never shows a credit id", () => {
    expect(JSON.stringify([usableRecord, listing])).not.toContain(CREDIT_ID);
  });
});
