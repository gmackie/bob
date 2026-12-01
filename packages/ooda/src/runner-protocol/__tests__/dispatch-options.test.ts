import { describe, expect, it } from "vitest";

import {
  parseDispatchOptions,
  permissionModeAllowed,
  permissionModeCap,
} from "../dispatch-options";

describe("dispatch options", () => {
  it("never lets a session exceed the runner's cap", () => {
    expect(permissionModeAllowed("prompt", "prompt")).toBe(true);
    expect(permissionModeAllowed("skip", "prompt")).toBe(false);
    expect(permissionModeAllowed("skip", "skip")).toBe(true);
    expect(permissionModeCap(undefined)).toBe("prompt");
    expect(permissionModeCap("SKIP")).toBe("prompt");
    expect(permissionModeCap("skip")).toBe("skip");
  });

  it("reads stored options and drops malformed ones", () => {
    expect(parseDispatchOptions('{"permissionMode":"skip"}')).toEqual({
      permissionMode: "skip",
    });
    expect(parseDispatchOptions("not json")).toEqual({});
    expect(parseDispatchOptions('{"callback":{"url":"http://x"}}')).toEqual({});
    expect(parseDispatchOptions(null)).toEqual({});
  });
});
