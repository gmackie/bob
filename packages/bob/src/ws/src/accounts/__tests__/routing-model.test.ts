import { describe, expect, it } from "vitest";

import {
  confirmationMatches,
  describeRoutingConflict,
  modelChoices,
  patchConfirmed,
  proxyRoutingChanges,
  proxyRoutingDraft,
  revertFieldsPatch,
  routingDraftFrom,
  routingPatch,
} from "../routing-model.js";
import { liveAccount } from "./fixtures.js";

describe("routing card", () => {
  const live = routingDraftFrom(liveAccount().routing);

  it("reads the live fields into a draft", () => {
    expect(live).toEqual({ priority: "5", weight: "2", note: "primary", excludedModels: ["claude-haiku-5"], disableCooling: false });
    expect(routingDraftFrom(undefined)).toEqual({ priority: "", weight: "", note: "", excludedModels: [], disableCooling: false });
  });

  it("sends only what changed, and an emptied field clears the override", () => {
    const { patch, changes, errors } = routingPatch(live, { ...live, priority: "", weight: "3", disableCooling: true });
    expect(errors).toEqual([]);
    expect(patch).toEqual({ priority: null, weight: 3, disableCooling: true });
    expect(changes.map((c) => `${c.label}: ${c.from} → ${c.to}`)).toEqual(["Priority: 5 → unset", "Weight: 2 → 3", "Cooling: on → off"]);
    expect(routingPatch(live, live)).toEqual({ patch: null, changes: [], errors: [] });
  });

  it("refuses bad numbers", () => {
    expect(routingPatch(live, { ...live, priority: "high" }).errors).toEqual(["Priority is a whole number (higher is tried first)."]);
    expect(routingPatch(live, { ...live, weight: "-1" }).patch).toBeNull();
  });

  it("excludes models picked from the account's list; clearing them sends null", () => {
    expect(routingPatch(live, { ...live, excludedModels: [] }).patch).toEqual({ excludedModels: null });
    expect(routingPatch(live, { ...live, excludedModels: ["claude-haiku-5", "claude-sonnet-5"] }).patch).toEqual({ excludedModels: ["claude-haiku-5", "claude-sonnet-5"] });
    expect(modelChoices(["claude-opus-5-5", "claude-sonnet-5"], ["claude-haiku-5"])).toEqual([
      { id: "claude-haiku-5", excluded: true, unlisted: true },
      { id: "claude-opus-5-5", excluded: false, unlisted: false },
      { id: "claude-sonnet-5", excluded: false, unlisted: false },
    ]);
  });

  it("builds the revert from the values before a change", () => {
    expect(revertFieldsPatch({ priority: 5, weight: null })).toEqual({ priority: 5, weight: null });
    expect(revertFieldsPatch(null)).toBeNull();
    expect(revertFieldsPatch({})).toBeNull();
  });
});

describe("proxy-wide routing", () => {
  const live = { strategy: "round-robin", sessionAffinity: true, sessionAffinityTtl: "1h" };

  it("one change per field, in order", () => {
    const draft = { ...proxyRoutingDraft(live), strategy: "fill-first", sessionAffinityTtl: "30m" };
    const { changes, lines, errors } = proxyRoutingChanges(live, draft);
    expect(errors).toEqual([]);
    expect(changes).toEqual([
      { field: "strategy", value: "fill-first" },
      { field: "sessionAffinityTtl", value: "30m" },
    ]);
    expect(lines).toEqual(["Strategy: Round-robin → Fill first", "Binding time-to-live: 1h → 30m"]);
  });

  it("refuses a bad time-to-live and an unknown strategy", () => {
    expect(proxyRoutingChanges(live, { ...proxyRoutingDraft(live), sessionAffinityTtl: "soon" }).errors[0]).toMatch(/duration/);
    expect(proxyRoutingChanges(live, { ...proxyRoutingDraft(live), strategy: "random" }).errors[0]).toMatch(/strategy is one of/);
  });

  it("needs the typed phrase", () => {
    expect(confirmationMatches("Change Routing ")).toBe(true);
    expect(confirmationMatches("yes")).toBe(false);
  });

  it("names what moved after a 412", () => {
    expect(describeRoutingConflict(live, { ...live, strategy: "fill-first" })).toEqual(["Strategy is now Fill first (you saw Round-robin)"]);
    expect(describeRoutingConflict(live, live)[0]).toMatch(/nothing you see here moved/);
  });
});

describe("reading saved values back", () => {
  it("is confirmed only when the heartbeat shows every field the save set", () => {
    const routing = liveAccount().routing;
    expect(patchConfirmed(routing, { priority: 5, weight: 2 })).toBe(true);
    expect(patchConfirmed(routing, { priority: 9 })).toBe(false);
    expect(patchConfirmed(routing, { excludedModels: ["claude-haiku-5"], disableCooling: false })).toBe(true);
    expect(patchConfirmed({ ...routing, note: undefined }, { note: null })).toBe(true);
  });
});
