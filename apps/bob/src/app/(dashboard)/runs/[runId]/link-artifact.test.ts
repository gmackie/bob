import { describe, expect, it } from "vitest";

import { linkArtifactOf } from "./link-artifact";

describe("linkArtifactOf", () => {
  it("reads an https link artifact", () => {
    expect(
      linkArtifactOf({
        metadata: {
          kind: "link",
          label: "LevelForge turn 16",
          url: "https://levelforge.io/projects/p/studio/turns/t",
        },
      }),
    ).toEqual({
      label: "LevelForge turn 16",
      url: "https://levelforge.io/projects/p/studio/turns/t",
    });
  });

  it("ignores other artifacts and never renders a non-https link", () => {
    expect(linkArtifactOf({ metadata: { kind: "trace_reference" } })).toBeNull();
    expect(
      linkArtifactOf({
        metadata: { kind: "link", label: "x", url: "javascript:alert(1)" },
      }),
    ).toBeNull();
    expect(
      linkArtifactOf({ metadata: { kind: "link", label: "x", url: "not a url" } }),
    ).toBeNull();
    expect(linkArtifactOf(null)).toBeNull();
  });
});
