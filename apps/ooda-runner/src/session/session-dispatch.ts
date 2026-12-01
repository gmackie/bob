import {
  DISPATCH_OPTIONS_EVENT,
  parseDispatchOptions,
  permissionModeAllowed,
  permissionModeCap,
  type PermissionMode,
} from "@gmacko/ooda/runner-protocol";

/**
 * A session's dispatch options (BOB-129), checked against this runner's cap.
 * The cap comes from OODA_MAX_PERMISSION_MODE (default "prompt"), so only a
 * runner set up for unattended work runs a session that asks for "skip".
 */
export function sessionDispatch(
  events: readonly { type: string; content?: string | null }[],
  env: Record<string, string | undefined> = process.env,
): {
  permissionMode: PermissionMode | undefined;
  links: { label: string; url: string }[];
} {
  const options = parseDispatchOptions(
    events.find((e) => e.type === DISPATCH_OPTIONS_EVENT)?.content,
  );
  const wanted = options.permissionMode ?? "prompt";
  const cap = permissionModeCap(env.OODA_MAX_PERMISSION_MODE);
  if (!permissionModeAllowed(wanted, cap)) {
    throw new Error(
      `Session asks for permissionMode "${wanted}", but this runner allows at most "${cap}" (OODA_MAX_PERMISSION_MODE).`,
    );
  }
  return { permissionMode: options.permissionMode, links: options.links ?? [] };
}
