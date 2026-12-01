import { z } from "zod";

/**
 * Per-session options a `runner.sendPrompt` caller may set (BOB-129). They
 * travel as one `dispatch_options` session event next to the `prompt` event,
 * so no runner_session column is needed and older runners ignore them.
 *
 * - `permissionMode`: how the agent handles tools outside its allowlist.
 *   "prompt" (default) pauses for an answer; "skip" runs unattended. A runner
 *   refuses a mode above its own cap (OODA_MAX_PERMISSION_MODE).
 * - `callback`: an https URL Bob POSTs once when the session finishes. The
 *   body carries no secret: the receiver re-reads the session to trust it.
 * - `links`: where the session's work is for, shown on the mirrored Bob run.
 */
export const DISPATCH_OPTIONS_EVENT = "dispatch_options";
export const CALLBACK_EVENT = "callback";

export const PERMISSION_MODES = ["prompt", "skip"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

const httpsUrl = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Must be an https URL without credentials");

export const DispatchOptionsSchema = z.object({
  permissionMode: z.enum(PERMISSION_MODES).optional(),
  callback: z.object({ url: httpsUrl }).optional(),
  links: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(80),
        url: httpsUrl,
      }),
    )
    .max(4)
    .optional(),
});
export type DispatchOptions = z.infer<typeof DispatchOptionsSchema>;

/** Options from a stored event; malformed content means none. */
export function parseDispatchOptions(
  content: string | null | undefined,
): DispatchOptions {
  if (!content) return {};
  try {
    const parsed = DispatchOptionsSchema.safeParse(JSON.parse(content));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

const RANK: Record<PermissionMode, number> = { prompt: 0, skip: 1 };

/** Whether a runner capped at `cap` may run a session asking for `wanted`. */
export function permissionModeAllowed(
  wanted: PermissionMode,
  cap: PermissionMode,
): boolean {
  return RANK[wanted] <= RANK[cap];
}

/** The runner's cap from its environment; anything unknown is "prompt". */
export function permissionModeCap(
  value: string | undefined,
): PermissionMode {
  return value === "skip" ? "skip" : "prompt";
}

/** What Bob POSTs to a session's callback URL. */
export interface SessionCallbackBody {
  sessionId: string;
  threadId: string;
  status: "completed" | "failed" | "cancelled";
  exitCode: number | null;
  completedAt: string | null;
}
