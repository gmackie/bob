import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { toolListEnvironment } from "../persona-tools";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "persona-tools-"));
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe("environment for an agent with a tool list", () => {
  it("drops the runner's own settings and secrets", () => {
    const env = toolListEnvironment({
      PATH: "/bin",
      CLAUDE_CONFIG_DIR: directory,
      BOB_API_KEY: "x",
      BOB_FORGEJO_TOKEN: "x",
      CLIPROXY_MANAGEMENT_KEY: "x",
      PULSE_API_KEY: "x",
      DATABASE_URL: "x",
    });

    expect(env).toEqual({ PATH: "/bin", CLAUDE_CONFIG_DIR: directory });
  });

  it("keeps a login from Claude's settings, and nothing else in that file", () => {
    writeFileSync(
      join(directory, "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "http://proxy", ANTHROPIC_AUTH_TOKEN: "login", OTHER: "x" },
        permissions: { allow: ["Bash"] },
      }),
    );

    expect(toolListEnvironment({ CLAUDE_CONFIG_DIR: directory })).toEqual({
      CLAUDE_CONFIG_DIR: directory,
      ANTHROPIC_BASE_URL: "http://proxy",
      ANTHROPIC_AUTH_TOKEN: "login",
    });
  });
});
