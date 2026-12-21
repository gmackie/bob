/**
 * Validation for /internal/proxy-manage. The body names an action and its
 * parameters; anything that is not an allowlisted action, or whose parameters
 * do not check out, is refused here instead of reaching the daemon. A URL or a
 * config path has nowhere to go: the parameters are rebuilt from known fields.
 */

import { isProxyManageAction, parseProxyManageParams, PROXY_MANAGE_ACCOUNT_ACTIONS } from "@bob/ws";

import type { ServerProxyManage } from "./protocol.js";

const MAX_ID = 256;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

export interface ParsedProxyManage {
  workspaceId: string;
  /** The user the API says made the call; used only when the principal is the shared secret. */
  actorUserId?: string;
  message: ServerProxyManage;
}

export function parseProxyManageBody(body: Record<string, unknown> | null | undefined): ParsedProxyManage | { error: string } {
  const workspaceId = text(body?.workspaceId, MAX_ID);
  const requestId = text(body?.requestId, 64);
  if (!workspaceId || !requestId) return { error: "Missing workspaceId or requestId" };
  const action = body?.action;
  if (!isProxyManageAction(action)) return { error: "Unknown action" };
  const accountId = text(body?.accountId, MAX_ID);
  if (PROXY_MANAGE_ACCOUNT_ACTIONS.has(action) && !accountId) return { error: "accountId is required for this action" };
  const params = parseProxyManageParams(action, body?.params);
  if (!params.ok) return { error: params.error };
  const actorUserId = text(body?.actorUserId, MAX_ID);
  const message: ServerProxyManage = {
    type: "proxy_manage",
    requestId,
    action,
    ...(accountId && PROXY_MANAGE_ACCOUNT_ACTIONS.has(action) ? { accountId } : {}),
    ...(Object.keys(params.value).length ? { params: params.value } : {}),
  };
  return { workspaceId, ...(actorUserId ? { actorUserId } : {}), message };
}
