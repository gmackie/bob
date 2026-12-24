import { describe, expect, it } from "vitest";

import { CodexAdapter, GrokAdapter } from "../index";

describe("deny mode", () => {
  it.each([new CodexAdapter(), new GrokAdapter()])("$id refuses a list it cannot enforce", (adapter) => {
    expect(() =>
      adapter.buildCommand({
        prompt: "p",
        workspaceRoot: "/tmp/ws",
        allowedTools: ["Read"],
        permissionMode: "deny",
      }),
    ).toThrow("cannot enforce a tool list");
  });
});
