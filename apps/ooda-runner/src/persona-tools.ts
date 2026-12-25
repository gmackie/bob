import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** The runner's own settings and secrets. With them an agent could act as Bob. */
const RUNNER_ONLY =
  /^(BOB|GATEWAY|NUDGE|OODA|HERMES|SDLC|CLIPROXY|FORGE|FORGEJO|FORGEGRAPH|PULSE)_|^(DATABASE_URL|AUTH_SECRET)$/;

type Environment = Record<string, string | undefined>;

const claudeLoginSchema = z.object({
  env: z.object({
    ANTHROPIC_API_KEY: z.string().optional(),
    ANTHROPIC_AUTH_TOKEN: z.string().optional(),
    ANTHROPIC_BASE_URL: z.string().optional(),
    CLAUDE_CODE_OAUTH_TOKEN: z.string().optional(),
  }),
});

/**
 * A tool list makes Claude skip the runner's settings files, because those can
 * allow more tools. A login kept there still has to reach it, and nothing else.
 */
function claudeSettingsLogin(env: Environment): Environment {
  const directory = env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? homedir(), ".claude");

  try {
    const settings: unknown = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8"));
    return claudeLoginSchema.parse(settings).env;
  } catch {
    // No settings file, or no login in it. Claude uses its stored login.
    return {};
  }
}

export function hasToolList(persona: { allowedTools?: string[] } | undefined): boolean {
  return Boolean(persona?.allowedTools?.length);
}

/** Environment for an agent limited by a tool list. */
export function toolListEnvironment(env: Environment): Environment {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !RUNNER_ONLY.test(name))),
    ...claudeSettingsLogin(env),
  };
}
