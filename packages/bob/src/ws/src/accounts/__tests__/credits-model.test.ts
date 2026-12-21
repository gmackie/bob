import { describe, expect, it } from "vitest";

import { buildCreditHistory, buildResetCredits } from "../credits-model.js";
import { D, iso, NOW } from "./fixtures.js";

describe("Codex reset credits", () => {
  it("lists credits by expiry and never shows their ids", () => {
    const credits = buildResetCredits(
      [
        { id: "credit-2", status: "available", expiresAt: iso(10 * D) },
        { id: "credit-1", status: "available", expiresAt: iso(2 * D), grantedAt: iso(-5 * D) },
        { id: "credit-0", status: "consumed", expiresAt: iso(-D) },
      ],
      NOW,
    );
    expect(credits.map((c) => [c.status, c.redeemable])).toEqual([
      ["consumed", false],
      ["available", true],
      ["available", true],
    ]);
    expect(credits[1]!.expiresLabel).toMatch(/in 2d/);
    expect(JSON.stringify(credits)).not.toContain("credit-");
  });
});

describe("the poller's credit record", () => {
  it("keeps the newest observation per credit and never shows the credit's id", () => {
    const rows = buildCreditHistory(
      [
        { authIndex: "00112233aabbccdd", provider: "codex", credit: "cr_secretish_1", status: "available", supported: true, applicable: true, expiresAt: iso(3 * D), observedAt: iso(-2 * D) },
        { authIndex: "00112233aabbccdd", provider: "codex", credit: "cr_secretish_1", status: "consumed", supported: true, applicable: true, expiresAt: iso(3 * D), observedAt: iso(-D) },
        { authIndex: "00112233aabbccdd", provider: "codex", credit: "cr_secretish_2", status: "available", supported: true, applicable: null, expiresAt: iso(5 * D), observedAt: iso(-D) },
      ],
      NOW,
    );
    expect(rows.map((r) => [r.status, r.usable])).toEqual([
      ["consumed", false],
      ["available", true],
    ]);
    expect(JSON.stringify(rows)).not.toContain("cr_secretish");
  });

  it("reads statuses as whole words, so \"unused\" is usable and \"not-returned\" is not", () => {
    const at = (credit: string, status: string) => ({ authIndex: "00112233aabbccdd", provider: "codex", credit, status, supported: true, applicable: true, expiresAt: iso(3 * D), observedAt: iso(-D) });
    const rows = buildCreditHistory([at("a", "unused"), at("b", "not-returned"), at("c", "redeemable-later"), at("d", "used")], NOW);
    expect(rows.map((r) => [r.status, r.usable])).toEqual([
      ["unused", true],
      ["not-returned", false],
      ["redeemable-later", false],
      ["used", false],
    ]);
    // Both sources agree on what counts as spendable.
    const listed = buildResetCredits([{ id: "x", status: "unused", expiresAt: iso(3 * D) }], NOW);
    expect(listed[0]?.redeemable).toBe(true);
  });
});
