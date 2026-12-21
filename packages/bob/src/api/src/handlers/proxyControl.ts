/**
 * Act on the inference proxy from the UI.
 *
 * Like dispatchControl, this API touches nothing itself. It authorises the
 * caller and relays to the ws-gateway, which forwards to the workspace's
 * daemon; the daemon holds the proxy's management key and does the work. The
 * key never passes through here, and the result comes back asynchronously as
 * a `proxy_control_result` frame on the workspace socket followed by a fresh
 * host snapshot.
 */

import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";

import { workspaces } from "@bob/db/schema";
import { PROXY_MANAGE_ACCOUNT_ACTIONS, PROXY_MANAGE_ACTIONS, type ProxyManageAction } from "@bob/ws";

export { PROXY_MANAGE_ACTIONS };
export type ProxyManageActionId = ProxyManageAction;

export const PROXY_CONTROL_ACTIONS = [
  "refresh",
  "enable",
  "disable",
  "test",
  "verify",
  "reset_cooldown",
  "remove",
] as const;
export type ProxyControlActionId = (typeof PROXY_CONTROL_ACTIONS)[number];

export const PROXY_SIGN_IN_STEPS = ["start", "status", "complete", "cancel"] as const;
export type ProxySignInStepId = (typeof PROXY_SIGN_IN_STEPS)[number];

/** Where a sign-in stands; mirrors ProxySignInWire in @bob/ws. */
export interface ProxySignInState {
  step: ProxySignInStepId;
  status: "pending" | "ok" | "error" | "cancelled";
  provider?: string;
  state?: string;
  url?: string;
  flow?: "redirect" | "device";
  detail?: string;
}

interface Ctx {
  db: {
    query: {
      workspaces: {
        findFirst: (args: unknown) => Promise<{ id: string; ownerUserId: string } | undefined>;
      };
    };
  };
  userId: string;
}

/** Enabling an account spends the owner's subscription, so owner-only. */
async function assertWorkspaceOwner(ctx: Ctx, workspaceId: string): Promise<void> {
  const workspace = await ctx.db.query.workspaces.findFirst({
    where: eq(workspaces.id, workspaceId),
    columns: { id: true, ownerUserId: true },
  });
  if (!workspace) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Workspace not found" });
  }
  if (workspace.ownerUserId !== ctx.userId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only the workspace owner can change the inference proxy",
    });
  }
}

export async function proxyControlSet(
  ctx: Ctx,
  input: { workspaceId: string; action: ProxyControlActionId; accountId?: string; requestId: string },
) {
  await assertWorkspaceOwner(ctx, input.workspaceId);

  const gatewayUrl = process.env.GATEWAY_URL;
  const secret = process.env.NUDGE_SHARED_SECRET;
  if (!gatewayUrl || !secret) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Gateway is not configured; cannot reach the host daemon",
    });
  }

  let response: Response;
  try {
    response = await fetch(`${gatewayUrl}/internal/proxy-control`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        action: input.action,
        ...(input.accountId ? { accountId: input.accountId } : {}),
        requestId: input.requestId,
        // Recorded with the account event the action writes.
        actorUserId: ctx.userId,
      }),
    });
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway unreachable" });
  }

  if (response.status === 503) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The host daemon is not connected. Proxy control needs the node online.",
    });
  }
  if (!response.ok) {
    throw new TRPCError({
      code: response.status === 403 ? "FORBIDDEN" : "INTERNAL_SERVER_ERROR",
      message: `Gateway rejected the request (${response.status})`,
    });
  }

  // The proxy's answer arrives asynchronously as proxy_control_result over the
  // workspace socket — this only says the command was delivered.
  return { ok: true as const, requestId: input.requestId };
}

const SIGN_IN_STATUSES = new Set(["pending", "ok", "error", "cancelled"]);

function readSignIn(value: unknown): ProxySignInState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const step = PROXY_SIGN_IN_STEPS.find((s) => s === raw.step);
  const status = typeof raw.status === "string" && SIGN_IN_STATUSES.has(raw.status) ? raw.status : undefined;
  if (!step || !status) return undefined;
  const str = (key: string) => (typeof raw[key] === "string" && raw[key] ? (raw[key] as string) : undefined);
  const flow = raw.flow === "device" ? "device" : raw.flow === "redirect" ? "redirect" : undefined;
  return {
    step,
    status: status as ProxySignInState["status"],
    ...(str("provider") ? { provider: str("provider") } : {}),
    ...(str("state") ? { state: str("state") } : {}),
    ...(str("url") ? { url: str("url") } : {}),
    ...(flow ? { flow } : {}),
    ...(str("detail") ? { detail: str("detail") } : {}),
  };
}

/**
 * Sign an account in to the inference proxy, one step per call.
 *
 * Unlike proxyControlSet, this waits for the daemon's answer and returns it:
 * `start` returns the provider's sign-in URL, which belongs to this caller
 * alone and is never broadcast on the workspace socket. Owner-only, like every
 * proxy change: a new account spends the owner's subscription.
 */
export async function proxySignIn(
  ctx: Ctx,
  input: {
    workspaceId: string;
    requestId: string;
    step: ProxySignInStepId;
    provider?: string;
    accountId?: string;
    state?: string;
    redirectUrl?: string;
  },
): Promise<{ ok: boolean; requestId: string; signIn?: ProxySignInState; detail?: string }> {
  await assertWorkspaceOwner(ctx, input.workspaceId);

  const gatewayUrl = process.env.GATEWAY_URL;
  const secret = process.env.NUDGE_SHARED_SECRET;
  if (!gatewayUrl || !secret) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Gateway is not configured; cannot reach the host daemon",
    });
  }

  let response: Response;
  try {
    response = await fetch(`${gatewayUrl}/internal/proxy-sign-in`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        step: input.step,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.accountId ? { accountId: input.accountId } : {}),
        ...(input.state ? { state: input.state } : {}),
        ...(input.redirectUrl ? { redirectUrl: input.redirectUrl } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway unreachable" });
  }

  if (response.status === 503) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The host daemon is not connected. Signing in needs the node online.",
    });
  }
  if (response.status === 504) {
    throw new TRPCError({ code: "TIMEOUT", message: "The host daemon did not answer in time; try again" });
  }
  if (!response.ok) {
    throw new TRPCError({
      code: response.status === 403 ? "FORBIDDEN" : response.status === 400 ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR",
      message: `Gateway rejected the request (${response.status})`,
    });
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway answered with an unreadable body" });
  }
  const signIn = readSignIn(body.signIn);
  return {
    ok: body.ok === true,
    requestId: input.requestId,
    ...(signIn ? { signIn } : {}),
    ...(typeof body.detail === "string" && body.detail ? { detail: body.detail } : {}),
  };
}

export interface ProxyLogsState {
  lines: string[];
  latest?: number;
  errorLogCount?: number;
}

function readLogs(value: unknown): ProxyLogsState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.lines)) return undefined;
  const latest = Number(raw.latest);
  const errorLogCount = Number(raw.errorLogCount);
  return {
    lines: raw.lines.filter((line): line is string => typeof line === "string").slice(-300),
    ...(Number.isFinite(latest) && latest > 0 ? { latest } : {}),
    ...(Number.isFinite(errorLogCount) && errorLogCount >= 0 ? { errorLogCount } : {}),
  };
}

/**
 * The inference proxy's recent log lines, redacted on the runner, for the
 * workspace owner only. Returned in the response, never broadcast.
 */
export async function proxyLogs(
  ctx: Ctx,
  input: { workspaceId: string; requestId: string; after?: number; limit?: number },
): Promise<{ ok: boolean; requestId: string; logs?: ProxyLogsState; detail?: string }> {
  await assertWorkspaceOwner(ctx, input.workspaceId);

  const gatewayUrl = process.env.GATEWAY_URL;
  const secret = process.env.NUDGE_SHARED_SECRET;
  if (!gatewayUrl || !secret) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Gateway is not configured; cannot reach the host daemon",
    });
  }

  let response: Response;
  try {
    response = await fetch(`${gatewayUrl}/internal/proxy-logs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        ...(input.after !== undefined ? { after: input.after } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway unreachable" });
  }
  if (response.status === 503) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The host daemon is not connected." });
  }
  if (response.status === 504) {
    throw new TRPCError({ code: "TIMEOUT", message: "The host daemon did not answer in time; try again" });
  }
  if (!response.ok) {
    throw new TRPCError({
      code: response.status === 403 ? "FORBIDDEN" : "INTERNAL_SERVER_ERROR",
      message: `Gateway rejected the request (${response.status})`,
    });
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway answered with an unreadable body" });
  }
  const logs = readLogs(body.logs);
  return {
    ok: body.ok === true,
    requestId: input.requestId,
    ...(logs ? { logs } : {}),
    ...(typeof body.detail === "string" && body.detail ? { detail: body.detail } : {}),
  };
}

/** What a proxy_manage answer carries; `data`'s shape is ProxyManageData in @bob/ws. */
export interface ProxyManageAnswer {
  ok: boolean;
  requestId: string;
  detail?: string;
  conflict?: boolean;
  etag?: string;
  data?: Record<string, unknown>;
}

/**
 * Owner-only management of the inference proxy beyond the account buttons:
 * routing fields (priority, weight, note, excluded models, cooling), client
 * pools, proxy-wide routing, session bindings, quota and credit history, and
 * Codex reset credits.
 *
 * Like sign-in, this waits for the daemon's answer and returns it to this
 * caller only. The request names an action and its parameters; the gateway
 * checks them again and the daemon a third time, and only the daemon knows a
 * URL or a config path. Writes carry the ETag the caller read (`params.etag`);
 * a stale one comes back as `conflict` with the current document.
 */
export async function proxyManage(
  ctx: Ctx,
  input: {
    workspaceId: string;
    requestId: string;
    action: ProxyManageActionId;
    accountId?: string;
    params?: Record<string, unknown>;
  },
): Promise<ProxyManageAnswer> {
  await assertWorkspaceOwner(ctx, input.workspaceId);
  if (PROXY_MANAGE_ACCOUNT_ACTIONS.has(input.action) && !input.accountId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This action needs an account" });
  }

  const gatewayUrl = process.env.GATEWAY_URL;
  const secret = process.env.NUDGE_SHARED_SECRET;
  if (!gatewayUrl || !secret) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Gateway is not configured; cannot reach the host daemon",
    });
  }

  let response: Response;
  try {
    response = await fetch(`${gatewayUrl}/internal/proxy-manage`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        action: input.action,
        // Recorded with the account event a change writes.
        actorUserId: ctx.userId,
        ...(input.accountId ? { accountId: input.accountId } : {}),
        ...(input.params ? { params: input.params } : {}),
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway unreachable" });
  }
  if (response.status === 503) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The host daemon is not connected." });
  }
  if (response.status === 504) {
    throw new TRPCError({ code: "TIMEOUT", message: "The host daemon did not answer in time; try again" });
  }
  if (!response.ok) {
    let reason = "";
    try {
      const body = (await response.json()) as { error?: unknown };
      reason = typeof body.error === "string" ? body.error.slice(0, 300) : "";
    } catch {
      reason = "";
    }
    throw new TRPCError({
      code: response.status === 403 ? "FORBIDDEN" : response.status === 400 ? "BAD_REQUEST" : "INTERNAL_SERVER_ERROR",
      message: reason ? `Gateway rejected the request: ${reason}` : `Gateway rejected the request (${response.status})`,
    });
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Gateway answered with an unreadable body" });
  }
  const data = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as Record<string, unknown>) : undefined;
  return {
    ok: body.ok === true,
    requestId: input.requestId,
    ...(typeof body.detail === "string" && body.detail ? { detail: body.detail } : {}),
    ...(body.conflict === true ? { conflict: true } : {}),
    ...(typeof body.etag === "string" && body.etag ? { etag: body.etag } : {}),
    ...(data ? { data } : {}),
  };
}
