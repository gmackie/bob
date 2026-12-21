import { describe, expect, it } from "vitest";

import { loadFailure } from "./load-state";

describe("loadFailure", () => {
  it("keeps the screen when a refetch fails after data loaded", () => {
    expect(loadFailure(new Error("Network request failed"), true)).toEqual({ blocking: false, text: "Could not refresh: Network request failed. Showing what was loaded last." });
  });

  it("replaces the screen only when there is nothing to show", () => {
    expect(loadFailure(new Error("Network request failed"), false)).toEqual({ blocking: true, text: "Could not load: Network request failed. Pull to try again." });
  });

  it("says owners only for a refusal, not for a blip", () => {
    expect(loadFailure(Object.assign(new Error("nope"), { code: "FORBIDDEN" }), false)?.text).toMatch(/owners only/);
    expect(loadFailure(new Error("Forbidden: owner access required"), false)?.text).toMatch(/owners only/);
    expect(loadFailure(new Error("timeout"), false)?.text).not.toMatch(/owners/);
    expect(loadFailure(null, false)).toBeNull();
  });
});
