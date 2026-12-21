import { initTelemetry, shutdownTelemetry, traceHttpRequest } from "@gmacko/core/telemetry/node";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { db } from "@bob/db/client";
import { sessionEvents, eventLog } from "@bob/db/schema";
import {
  initNodeObservability,
  resolveObservabilityConfig,
  shutdownNodeObservability,
} from "@bob/observability";

import { EventPersistence, type SessionEventRecord } from "./persistence.js";
import { OutboxWorker } from "./outbox.js";
import { Relay, budgetStore } from "./relay.js";
import { createBudgetUsageHandler } from "./budget-http.js";
import { ingestBudgetUsage } from "./budget-ingest.js";
import { parseProxySignInBody } from "./proxy-sign-in.js";
import { parseProxyManageBody } from "./proxy-manage.js";
import {
  createNudgeHandler,
  createWorkspaceEventHandler,
  readJsonBody,
  bearerFrom,
} from "./nudge.js";
import { startFgEventsBridge } from "./fg-events.js";
import {
  assertNoAuthBypassInProduction,
  validateBrowserToken,
  validateDaemonAuth,
  validateInternalBearer,
  workspaceOwnerId,
  type InternalPrincipal,
} from "./auth.js";

/**
 * Audit an internal control-plane call. Best-effort — an audit failure must
 * never block the action. Records the acting principal (the api-key owner, or
 * the sentinel legacy id) so cross-user internal calls are attributable.
 */
function auditInternal(
  principal: InternalPrincipal,
  eventType: string,
  payload: Record<string, unknown>,
): void {
  // event_log.user_id is an FK to a real user, so a legacy (shared-secret)
  // principal has no valid id to write — inserting a sentinel would violate the
  // FK and the row would be silently lost. Log legacy calls to the console
  // (they are the deprecated ramp path anyway) and only persist api-key calls.
  if (principal.kind !== "apiKey") {
    console.warn(
      `[ws-gateway] internal ${eventType} via legacy shared secret (unaudited):`,
      JSON.stringify(payload),
    );
    return;
  }
  void db
    .insert(eventLog)
    .values({ userId: principal.userId, eventType, payload })
    .catch((err) =>
      console.error(
        `[ws-gateway] internal audit write failed (${eventType}):`,
        err,
      ),
    );
}

/**
 * An api-key principal may only act on its own user's resources. Legacy
 * (shared ops secret) is unscoped by nature. Returns true if the principal is
 * allowed to act as `targetUserId`.
 */
function principalMayActAs(
  principal: InternalPrincipal,
  targetUserId: string,
): boolean {
  return principal.kind === "legacy" || principal.userId === targetUserId;
}

// Boot guard: a stray BOB_AUTH_BYPASS in a production unit must be a loud
// startup failure, never a silently fake-authenticated control plane.
try {
  assertNoAuthBypassInProduction();
} catch (err) {
  console.error(
    `[ws-gateway] FATAL: ${err instanceof Error ? err.message : err}`,
  );
  process.exit(1);
}

const PORT = parseInt(process.env.GATEWAY_PORT ?? "3003", 10);
const HEARTBEAT_INTERVAL_MS = 30_000;
const NUDGE_SHARED_SECRET = process.env.NUDGE_SHARED_SECRET ?? "";

const observabilityConfig = resolveObservabilityConfig({
  serviceName: "bob-ws-gateway",
});
initNodeObservability(observabilityConfig);

if (
  !NUDGE_SHARED_SECRET &&
  process.env.BOB_ALLOW_LEGACY_NUDGE_SECRET !== "false" &&
  process.env.NODE_ENV !== "test"
) {
  console.error(
    "[ws-gateway] FATAL: NUDGE_SHARED_SECRET env var is required " +
      "(or set BOB_ALLOW_LEGACY_NUDGE_SECRET=false once every internal caller uses an API key)",
  );
  process.exit(1);
}

// Legacy producers have no durable producer ACK. Their server acceptance boundary
// is the database commit; failures propagate before relay fanout. New sendSeq
// envelopes use the relay's transactional, idempotent persist-then-ACK path.
const writer = new EventPersistence(async (event) => {
  await db
    .insert(sessionEvents)
    .values(event)
    .onConflictDoNothing({
      target: [sessionEvents.sessionId, sessionEvents.seq],
    });
});

const relay = new Relay({
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  persistEvent: (event: SessionEventRecord) => {
    return writer.write(event);
  },
  validateBrowserToken,
  validateDaemonAuth,
});

// ForgeGraph → cockpit bridge (dark without FG_API_TOKEN). CI build, changeset,
// deploy and alert events from FG's SSE feed become external_pipeline_changed
// invalidations so every open wall refetches immediately.
const FG_API_TOKEN = process.env.FG_API_TOKEN ?? "";
const FG_API_URL = process.env.FG_API_URL ?? "https://forgegraf.com";
let stopFgBridge: (() => void) | null = null;
if (FG_API_TOKEN) {
  stopFgBridge = startFgEventsBridge({
    baseUrl: FG_API_URL,
    token: FG_API_TOKEN,
    onEvents: (events) => {
      const sent = relay.broadcastGlobalInvalidation(
        "external_pipeline_changed",
        {
          source: "forgegraph",
          types: events.map((e) => e.type),
          events: events.slice(0, 20),
        },
      );
      if (sent)
        console.log(
          `[fg-events] ${events.length} event(s) → ${sent} wall(s): ${events.map((e) => e.type).join(", ")}`,
        );
    },
  });
} else {
  console.log("[fg-events] FG_API_TOKEN not set — ForgeGraph bridge off");
}

// Outbox worker: delivers transition pushes with retries; receipts cron
// resolves downstream APNs/FCM failures and prunes dead tokens.
const outboxWorker = new OutboxWorker();
outboxWorker.start();

const nudgeHandler = createNudgeHandler({
  authorize: validateInternalBearer,
  resolveWorkspaceOwner: workspaceOwnerId,
  onAudit: auditInternal,
  onNudge: (body) =>
    relay.nudgeSession(
      body as unknown as Parameters<typeof relay.nudgeSession>[0],
    ),
});
const workspaceEventHandler = createWorkspaceEventHandler({
  authorize: validateInternalBearer,
  resolveWorkspaceOwner: workspaceOwnerId,
  onAudit: auditInternal,
  onEvent: (body) => relay.notifyWorkspaceEvent(body),
});

// BOB-76: token-ledger totals from the budget collector on the proxy host.
const budgetUsageHandler = createBudgetUsageHandler({
  authorize: validateInternalBearer,
  resolveWorkspaceOwner: workspaceOwnerId,
  onAudit: auditInternal,
  ingest: (scope, message) => ingestBudgetUsage(db, budgetStore, scope, message),
});

initTelemetry({ serviceName: "bob-ws-gateway" });

// HTTP server (handles /health and /internal/nudge)
const server = createServer(traceHttpRequest(async (req, res) => {
  if (!req.url) {
    res.writeHead(404);
    res.end();
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    const stats = relay.getStats();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        uptimeSeconds: Math.floor(process.uptime()),
        ...stats,
        writerHealthy: writer.isHealthy(),
      }),
    );
    return;
  }

  if (req.method === "POST" && req.url === "/internal/nudge") {
    await nudgeHandler(req, res);
    return;
  }

  if (req.method === "POST" && req.url === "/internal/budget-usage") {
    await budgetUsageHandler(req, res);
    return;
  }

  if (req.method === "POST" && req.url === "/internal/workspace-event") {
    await workspaceEventHandler(req, res);
    return;
  }

  if (req.method === "POST" && req.url === "/internal/session-send") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      userId?: string;
      sessionId?: string;
      message?: string;
    } | null;
    if (!body?.userId || !body?.sessionId || !body?.message) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "Missing userId, sessionId, or message" }),
      );
      return;
    }
    // A per-user API key may only act on its own sessions. Without this an
    // api-key holder could steer any other user's run by supplying their id.
    if (!principalMayActAs(principal, body.userId)) {
      auditInternal(principal, "internal.denied", {
        endpoint: "session-send",
        targetUserId: body.userId,
        sessionId: body.sessionId,
      });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Forbidden: key does not own this user's sessions",
        }),
      );
      return;
    }
    auditInternal(principal, "internal.session_send", {
      targetUserId: body.userId,
      sessionId: body.sessionId,
    });
    const delivered = await relay.sendToSession(
      body.sessionId,
      body.userId,
      body.message,
    );
    res.writeHead(delivered ? 200 : 404, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify({ ok: delivered }));
    return;
  }

  // Browser-driven agent re-authentication. Triggering a login mutates the
  // host's credential files, so it is gated on the workspace OWNER: an api key
  // scoped to some other user must not be able to start a sign-in on a host it
  // does not own, nor read the verification link that comes back.
  if (req.method === "POST" && req.url === "/internal/agent-auth") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      workspaceId?: string;
      action?: "start" | "code" | "cancel";
      requestId?: string;
      provider?: string;
      value?: string;
    } | null;
    if (!body?.workspaceId || !body?.action || !body?.requestId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "Missing workspaceId, action, or requestId" }),
      );
      return;
    }

    const ownerId = await workspaceOwnerId(body.workspaceId);
    if (!ownerId || !principalMayActAs(principal, ownerId)) {
      auditInternal(principal, "internal.denied", {
        endpoint: "agent-auth",
        workspaceId: body.workspaceId,
      });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "Forbidden: not this workspace's owner" }),
      );
      return;
    }

    const providers = ["claude", "codex", "grok", "cursor-agent"] as const;
    let message;
    if (body.action === "start") {
      const provider = providers.find((p) => p === body.provider);
      if (!provider) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unknown provider" }));
        return;
      }
      message = {
        type: "agent_auth_start" as const,
        requestId: body.requestId,
        provider,
      };
    } else if (body.action === "code") {
      if (!body.value) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Missing value" }));
        return;
      }
      message = {
        type: "agent_auth_input" as const,
        requestId: body.requestId,
        value: body.value,
      };
    } else {
      message = {
        type: "agent_auth_cancel" as const,
        requestId: body.requestId,
      };
    }

    // Audit the action, never the code itself.
    auditInternal(principal, "internal.agent_auth", {
      workspaceId: body.workspaceId,
      action: body.action,
      provider: body.provider,
    });

    const delivered = relay.requestAgentAuth(body.workspaceId, message);
    res.writeHead(delivered ? 200 : 503, {
      "Content-Type": "application/json",
    });
    res.end(
      JSON.stringify(
        delivered ? { ok: true } : { error: "Host daemon is not connected" },
      ),
    );
    return;
  }

  // Start or stop the host's standalone task runner.
  //
  // Same owner gate as agent-auth: this starts a process that claims work and
  // spends money on the owner's account, so an api key scoped to another user
  // must not reach it. The unit itself is a constant in the daemon — nothing
  // here names a systemd unit.
  if (req.method === "POST" && req.url === "/internal/dispatch-control") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      workspaceId?: string;
      action?: string;
      requestId?: string;
    } | null;
    if (!body?.workspaceId || !body?.requestId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing workspaceId or requestId" }));
      return;
    }

    const action = (["start", "stop"] as const).find((a) => a === body.action);
    if (!action) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unknown action" }));
      return;
    }

    const ownerId = await workspaceOwnerId(body.workspaceId);
    if (!ownerId || !principalMayActAs(principal, ownerId)) {
      auditInternal(principal, "internal.denied", {
        endpoint: "dispatch-control",
        workspaceId: body.workspaceId,
      });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: "Forbidden: not this workspace's owner" }),
      );
      return;
    }

    auditInternal(principal, "internal.dispatch_control", {
      workspaceId: body.workspaceId,
      action,
    });

    const delivered = relay.requestDispatchControl(body.workspaceId, {
      type: "dispatch_control",
      requestId: body.requestId,
      action,
    });
    res.writeHead(delivered ? 200 : 503, {
      "Content-Type": "application/json",
    });
    res.end(
      JSON.stringify(
        delivered ? { ok: true } : { error: "Host daemon is not connected" },
      ),
    );
    return;
  }

  // Act on the inference proxy: refresh, enable or disable an account, or test
  // the connection. Owner-gated like dispatch-control: enabling an account
  // spends the owner's subscription. The proxy's management key lives on the
  // daemon's host and never passes through here.
  if (req.method === "POST" && req.url === "/internal/proxy-control") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      workspaceId?: string;
      action?: string;
      accountId?: string;
      requestId?: string;
      actorUserId?: unknown;
    } | null;
    if (!body?.workspaceId || !body?.requestId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing workspaceId or requestId" }));
      return;
    }
    const action = (
      ["refresh", "enable", "disable", "test", "verify", "reset_cooldown", "remove"] as const
    ).find((a) => a === body.action);
    if (!action) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unknown action" }));
      return;
    }
    if (action !== "test" && !body.accountId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "accountId is required for this action" }));
      return;
    }

    const ownerId = await workspaceOwnerId(body.workspaceId);
    if (!ownerId || !principalMayActAs(principal, ownerId)) {
      auditInternal(principal, "internal.denied", {
        endpoint: "proxy-control",
        workspaceId: body.workspaceId,
      });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: not this workspace's owner" }));
      return;
    }

    auditInternal(principal, "internal.proxy_control", {
      workspaceId: body.workspaceId,
      action,
    });

    // Account history names who acted: the api-key owner, or the user the API
    // vouches for when it calls with the shared secret.
    const actor = principal.kind === "apiKey" ? principal.userId : typeof body.actorUserId === "string" && body.actorUserId.length <= 256 ? body.actorUserId : null;
    const delivered = relay.requestProxyControl(
      body.workspaceId,
      {
        type: "proxy_control",
        requestId: body.requestId,
        action,
        ...(body.accountId ? { accountId: body.accountId } : {}),
      },
      { actor },
    );
    res.writeHead(delivered ? 200 : 503, { "Content-Type": "application/json" });
    res.end(JSON.stringify(delivered ? { ok: true } : { error: "Host daemon is not connected" }));
    return;
  }

  // Sign an account in to the inference proxy, one step per request. Owner-
  // gated like proxy-control. Unlike proxy-control this waits for the daemon's
  // answer and returns it in the response instead of broadcasting it: `start`
  // carries the provider's sign-in URL, which is for the caller alone. Neither
  // the URL nor the pasted redirect is logged or audited.
  if (req.method === "POST" && req.url === "/internal/proxy-sign-in") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      workspaceId?: string;
      requestId?: string;
      step?: string;
      provider?: string;
      accountId?: string;
      state?: string;
      redirectUrl?: string;
    } | null;
    const parsed = parseProxySignInBody(body);
    if ("error" in parsed) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: parsed.error }));
      return;
    }

    const ownerId = await workspaceOwnerId(parsed.workspaceId);
    if (!ownerId || !principalMayActAs(principal, ownerId)) {
      auditInternal(principal, "internal.denied", {
        endpoint: "proxy-sign-in",
        workspaceId: parsed.workspaceId,
      });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: not this workspace's owner" }));
      return;
    }

    auditInternal(principal, "internal.proxy_sign_in", {
      workspaceId: parsed.workspaceId,
      step: parsed.message.step,
      ...(parsed.message.provider ? { provider: parsed.message.provider } : {}),
      ...(parsed.message.accountId ? { accountId: parsed.message.accountId } : {}),
    });

    const answer = await relay.requestProxySignIn(parsed.workspaceId, parsed.message);
    if (answer === "offline") {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Host daemon is not connected" }));
      return;
    }
    if (answer === "timeout") {
      res.writeHead(504, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "The host daemon did not answer in time" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: answer.ok,
        ...(answer.signIn ? { signIn: answer.signIn } : {}),
        ...(answer.detail ? { detail: answer.detail } : {}),
      }),
    );
    return;
  }

  // Owner-only proxy management: routing fields, client pools, proxy-wide
  // routing, session bindings, quota and credit history, Codex reset credits.
  // The body names an action; the daemon owns every URL and config path. The
  // answer goes back to this caller only, like sign-in.
  if (req.method === "POST" && req.url === "/internal/proxy-manage") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const parsed = parseProxyManageBody((await readJsonBody(req)) as Record<string, unknown> | null);
    if ("error" in parsed) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: parsed.error }));
      return;
    }
    const ownerId = await workspaceOwnerId(parsed.workspaceId);
    if (!ownerId || !principalMayActAs(principal, ownerId)) {
      auditInternal(principal, "internal.denied", { endpoint: "proxy-manage", workspaceId: parsed.workspaceId });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: not this workspace's owner" }));
      return;
    }
    auditInternal(principal, "internal.proxy_manage", {
      workspaceId: parsed.workspaceId,
      action: parsed.message.action,
      ...(parsed.message.accountId ? { accountId: parsed.message.accountId } : {}),
    });
    const actor = principal.kind === "apiKey" ? principal.userId : (parsed.actorUserId ?? null);
    const answer = await relay.requestProxyManage(parsed.workspaceId, parsed.message, { actor });
    if (answer === "offline" || answer === "timeout") {
      res.writeHead(answer === "offline" ? 503 : 504, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: answer === "offline" ? "Host daemon is not connected" : "The host daemon did not answer in time" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: answer.ok === true,
        ...(typeof answer.detail === "string" && answer.detail ? { detail: answer.detail.slice(0, 1_000) } : {}),
        ...(answer.conflict === true ? { conflict: true } : {}),
        ...(typeof answer.etag === "string" && answer.etag.length <= 200 ? { etag: answer.etag } : {}),
        ...(answer.data && typeof answer.data === "object" && !Array.isArray(answer.data) ? { data: answer.data } : {}),
      }),
    );
    return;
  }

  // The proxy's recent log lines, redacted on the runner. Owner-gated and
  // returned to the caller only, like sign-in.
  if (req.method === "POST" && req.url === "/internal/proxy-logs") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      workspaceId?: unknown;
      requestId?: unknown;
      after?: unknown;
      limit?: unknown;
    } | null;
    if (typeof body?.workspaceId !== "string" || typeof body?.requestId !== "string" || !body.workspaceId || !body.requestId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing workspaceId or requestId" }));
      return;
    }
    const ownerId = await workspaceOwnerId(body.workspaceId);
    if (!ownerId || !principalMayActAs(principal, ownerId)) {
      auditInternal(principal, "internal.denied", { endpoint: "proxy-logs", workspaceId: body.workspaceId });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden: not this workspace's owner" }));
      return;
    }
    const after = typeof body.after === "number" && Number.isFinite(body.after) ? body.after : undefined;
    const limit = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
    const answer = await relay.requestProxyLogs(body.workspaceId, {
      type: "proxy_logs",
      requestId: body.requestId.slice(0, 64),
      ...(after !== undefined ? { after } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (answer === "offline" || answer === "timeout") {
      res.writeHead(answer === "offline" ? 503 : 504, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: answer === "offline" ? "Host daemon is not connected" : "The host daemon did not answer in time" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(
      JSON.stringify({
        ok: answer.ok,
        ...(answer.logs ? { logs: answer.logs } : {}),
        ...(answer.detail ? { detail: answer.detail } : {}),
      }),
    );
    return;
  }

  if (req.method === "POST" && req.url === "/internal/session-stop") {
    const bearer = bearerFrom(req.headers.authorization);
    const principal = bearer ? await validateInternalBearer(bearer) : null;
    if (!principal) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = (await readJsonBody(req)) as {
      userId?: string;
      sessionId?: string;
    } | null;
    if (!body?.userId || !body?.sessionId) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing userId or sessionId" }));
      return;
    }
    if (!principalMayActAs(principal, body.userId)) {
      auditInternal(principal, "internal.denied", {
        endpoint: "session-stop",
        targetUserId: body.userId,
        sessionId: body.sessionId,
      });
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "Forbidden: key does not own this user's sessions",
        }),
      );
      return;
    }
    auditInternal(principal, "internal.session_stop", {
      targetUserId: body.userId,
      sessionId: body.sessionId,
    });
    const result = await relay.requestSessionStop(body.userId, body.sessionId);
    if (result === "not_found") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session not found" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, delivered: result.delivered }));
    return;
  }

  res.writeHead(404);
  res.end();
}, ["/health", "/internal/nudge", "/internal/workspace-event", "/internal/session-send"]));

// WebSocket server mounted on /sessions
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (req.url !== "/sessions") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    relay.handleConnection(ws);
  });
});

server.listen(PORT, () => {
  console.log(`[ws-gateway] listening on port ${PORT}`);
});

// Graceful shutdown
async function shutdown(signal: string) {
  stopFgBridge?.();
  console.log(`[ws-gateway] received ${signal}, shutting down`);
  outboxWorker.stop();
  server.close();
  wss.clients.forEach((ws) => ws.close());
  let exitCode = 0;
  try {
    await relay.drain();
    await writer.stop();
  } catch (error) {
    console.error("[ws-gateway] Incomplete persistence shutdown", error);
    exitCode = 1;
  }
  await Promise.all([
    shutdownNodeObservability(),
    shutdownTelemetry().catch(() => console.error("[telemetry] shutdown flush failed")),
  ]);
  process.exit(exitCode);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
