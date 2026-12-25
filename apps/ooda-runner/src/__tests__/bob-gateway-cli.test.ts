import { describe, expect, it } from "vitest";

import { buildCliCommand } from "../bob-gateway";

describe("Bob gateway CLI commands", () => {
  it("invokes Cursor Agent explicitly instead of the generic agent binary", () => {
    expect(
      buildCliCommand("cursor", "Reply with exactly CURSOR_OK", {
        personaConfig: { model: "cursor-model" },
      }),
    ).toEqual({
      command: "cursor-agent",
      args: [
        "--print",
        "--yolo",
        "--trust",
        "--model",
        "cursor-model",
        "Reply with exactly CURSOR_OK",
      ],
    });
  });

  it("limits Claude to the persona's tool list without skipping permissions", () => {
    const { args } = buildCliCommand("claude", "go", {
      personaConfig: { allowedTools: ["Read", "Bash(git diff *)"], autonomyLevel: "full" },
    });

    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Bash");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Bash(git diff *)");
  });

  it("keeps the prompt out of the tool list when there is no system prompt", () => {
    const { args } = buildCliCommand("claude", "go", {
      personaConfig: { allowedTools: ["Read"] },
    });

    expect(args.slice(-4)).toEqual(["--allowedTools", "Read", "--", "go"]);
  });

  it.each(["codex", "cursor", "grok", "unknown"])("refuses a tool list on %s", (agent) => {
    expect(() =>
      buildCliCommand(agent, "go", { personaConfig: { allowedTools: ["Read"] } }),
    ).toThrow("cannot enforce");
  });

  it("leaves an agent without a tool list unchanged", () => {
    expect(buildCliCommand("claude", "go", {}).args).toContain("--dangerously-skip-permissions");
  });
});
