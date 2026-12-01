import { describe, expect, it } from "vitest";

import { sessionDispatch } from "../session-dispatch";

const options = (value: unknown) => [
  { type: "prompt", content: "Play the build." },
  { type: "dispatch_options", content: JSON.stringify(value) },
];

describe("sessionDispatch", () => {
  it("leaves a session without options on the adapter default", () => {
    expect(sessionDispatch([{ type: "prompt", content: "x" }], {})).toEqual({
      permissionMode: undefined,
      links: [],
    });
  });

  it("refuses an unattended session on a runner capped at prompt", () => {
    expect(() => sessionDispatch(options({ permissionMode: "skip" }), {})).toThrow(
      /allows at most "prompt"/,
    );
    expect(() =>
      sessionDispatch(options({ permissionMode: "skip" }), {
        OODA_MAX_PERMISSION_MODE: "nonsense",
      }),
    ).toThrow(/OODA_MAX_PERMISSION_MODE/);
  });

  it("runs it, with its links, on a runner that allows skip", () => {
    const links = [
      { label: "LevelForge turn 16", url: "https://levelforge.io/projects/p/studio/turns/t" },
    ];
    expect(
      sessionDispatch(options({ permissionMode: "skip", links }), {
        OODA_MAX_PERMISSION_MODE: "skip",
      }),
    ).toEqual({ permissionMode: "skip", links });
    expect(
      sessionDispatch(options({ permissionMode: "prompt" }), {
        OODA_MAX_PERMISSION_MODE: "skip",
      }).permissionMode,
    ).toBe("prompt");
  });

  it("ignores malformed options rather than guessing", () => {
    expect(
      sessionDispatch(
        [{ type: "dispatch_options", content: '{"permissionMode":"root"}' }],
        {},
      ),
    ).toEqual({ permissionMode: undefined, links: [] });
  });
});
