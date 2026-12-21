import { readTraceReportScope } from "./trace-report-scope.js";
import type { WebSocket } from "ws";
import { spawnFailureAgent } from "./spawn-failure";
import { eq, and, or, gt, lt, inArray, asc, desc, sql, isNull, registerSessionAgentRun } from "@bob/db";
import { db } from "@bob/db/client";
import { chatConversations, repositories, sessionEvents, taskRuns, workItems, agentRuns, activities, workspaces, tenants, tenantMembers, planDrafts, pullRequests, runnerLeases, gatewayConfig, eventLog, workspaceMembers, user } from "@bob/db/schema";

import {
  parseClientMessage,
  encodeServerMessage,
  createError,
  type ClientMessage,
  type ClientHello,
  type ClientSubscribe,
  type ClientUnsubscribe,
  type ClientInput,
  type ClientApprove,
  type ClientStopSession,
  type ClientSessionEvent,
  type ClientSessionStatus,
  type ClientSessionClaimed,
  type ClientSubscribeWorkspace,
  type ClientPresenceUpdate,
  type ClientCollabChat,
  type ServerMessage,
  type ServerWorkspaceInvalidationType,
  type SessionStatus,
  type HostSnapshotWire,
  type ServerAgentAuthStart,
  type ServerDispatchControl,
  type ServerAgentAuthInput,
  type ServerAgentAuthCancel,
  type SessionPresenceParticipant,
} from "./protocol.js";
import type {
  ClientProxyLogsResult,
  ClientProxyManageResult,
  ClientProxySignInResult,
  ServerProxyControl,
  ServerProxyLogs,
  ServerProxyManage,
  ServerProxySignIn,
} from "./protocol.js";
import type { SessionEventRecord } from "./persistence.js";

/** Daemon answers that go back to the one request that asked, never broadcast. */
type PrivateProxyAnswer = ClientProxySignInResult | ClientProxyLogsResult | ClientProxyManageResult;
import { pushToUser } from "./push.js";
import { workspaceOwnerId } from "./auth.js";
import { ProxyAlertNotifier } from "./proxy-alert-notifier.js";
import { AccountAlertNotifier } from "./account-alert-notifier.js";
import { ingestAccountStates, ingestBudgetUsage, ingestMeterSamples, ingestQuotaSamples, type BudgetStore } from "./budget-ingest.js";
import { controlAuditEvent, type ControlAuditInput } from "./account-audit.js";
import { PROXY_MANAGE_MUTATIONS } from "@bob/ws";
import { recordAccountEvents, recordAccountStates, recordMeterSamples, recordPollerMeterSamples, upsertBobSessions, upsertBudgetAccounts, upsertSessionLinks, upsertUsageBuckets } from "@bob/db";
import { enqueueTransition } from "./outbox.js";
import { parsePrUrl } from "./pr-url.js";
import { orphanReapCutoffs } from "./reap-orphans.js";
import {
  ACTIVE_AGENT_RUN_STATUSES,
  TERMINAL_SESSION_STATUSES,
  reconciledRunStatus,
} from "./reconcile-runs.js";
import { syncSessionPlanningDrafts } from "./planning-drafts-db.js";
import { commitSessionPlanningIssues } from "./commit-planning-issues.js";

const REPLAY_LIMIT = 500;

// Single source of truth for status-set membership so the state machine, lease
// sweep, and stop path can't drift (they previously encoded these inline and
// disagreed — e.g. stop didn't know about "blocked"/"host_unknown").
// A terminal state can never be downgraded and is never swept.
const TERMINAL_STATUSES = ["completed", "failed", "error", "interrupted", "stopped"] as const;
// Statuses the lease sweep may move to host_unknown on contact loss.
const SWEEP_ACTIVE_STATUSES = ["running", "starting", "blocked", "stopping"] as const;
// Non-terminal statuses a user stop can act on. Includes the paused/lost states
// so a blocked or host_unknown run can actually be stopped (otherwise it pins
// forever while the UI reports the stop succeeded).
const STOPPABLE_STATUSES = [
  "pending",
  "provisioning",
  "starting",
  "running",
  "idle",
  "blocked",
  "host_unknown",
  "stopping",
] as const;

// Orphan reaper: a run stuck in an active status (queued/running) with NO
// session past its grace was never claimed — a crashed dispatch, a retired
// daemon, or an ancient dev artifact. Runs WITH a session are the lease sweep's
// domain (host_unknown), never the reaper's. Grace differs by status (see
// reap-orphans.ts): `running`+no-session is clearly stuck (1h), but
// `queued`+no-session may be legitimately waiting for a concurrency slot, so it
// gets a much longer grace to avoid false-failing a capped-but-alive run.
const REAP_INTERVAL_MS = 5 * 60_000;
/**
 * How long an unanswered approval may hold its slot before we call it abandoned.
 *
 * A `blocked` run is parked on a live agent process waiting for a human, so it
 * genuinely holds a runner slot and auto-drain counts it against the concurrency
 * cap. Nothing ever expired it, though — two prompts nobody answered pinned
 * concurrency=2 at zero free slots and silently sealed the whole pipeline for
 * two days ("N todo eligible yet 0 dispatched").
 *
 * The grace is deliberately generous: answering the next morning is normal, not
 * a failure. This keys on THE HUMAN not answering — never on the agent being
 * quiet — which is what separates it from the deleted 35-minute inactivity sweep
 * that manufactured false deaths out of long tool calls.
 */
const BLOCKED_ABANDON_MS = 24 * 60 * 60_000;

// How often the gateway pushes newly-pending sessions to connected daemons.
// 15s keeps dispatch→run latency low while the DB scan stays cheap (one indexed
// query per connected daemon). This is the reliable dispatch path — the CF
// Worker cannot reach /internal/nudge over HTTP post-supersession.
const PENDING_DELIVERY_INTERVAL_MS = 15_000;
const PENDING_OFFER_RETRY_MS = 30_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: unknown): s is string => typeof s === "string" && UUID_RE.test(s);

interface Connection {
  id: string;
  ws: WebSocket;
  kind: "browser" | "daemon" | "unauth";
  userId: string | null;
  workspaceId: string | null; // set for daemon
  hostId: string | null; // set for daemon (runner lease identity)
  clientId: string;
  subscribedSessions: Set<string>;
  heartbeatTimer: NodeJS.Timeout | null;
  alive: boolean;
  workspaceSubscribed: boolean;
  workspaceSubscriptionVersion: number;
  workspaceScopeId?: string;
  workspaceStatusFilter?: SessionStatus[];
  // An offer is not a claim: a busy daemon leaves it pending. Rate-limit
  // retries while allowing delivery again once capacity becomes available.
  deliveredSessions?: Map<string, number>;
  hostSnapshot?: HostSnapshotWire;
}

interface NudgeInput {
  sessionId: string;
  workspaceId: string;
  workingDirectory: string;
  agentType: string;
  title?: string;
  sessionType?: "execution" | "planning";
  planningContext?: {
    workspaceId: string;
    projectId: string;
    projectName: string;
    launchContext?: unknown;
  };
  description?: string;
  identifier?: string;
  branch?: string;
  personaId?: string;
  personaConfig?: {
    model?: string;
    systemPrompt?: string;
    allowedTools?: string[];
    autonomyLevel?: string;
    metadata?: Record<string, unknown>;
  };
}

export interface RelayConfig {
  heartbeatIntervalMs: number;
  persistEvent: (event: SessionEventRecord) => Promise<void> | void;
  validateBrowserToken: (token: string) => Promise<string | null>;
  validateDaemonAuth: (token: string, workspaceId: string) => Promise<string | null>;
}



export const budgetStore: BudgetStore = { recordAccountStates, recordMeterSamples, recordPollerMeterSamples, upsertBobSessions, upsertBudgetAccounts, upsertSessionLinks, upsertUsageBuckets };

export class Relay {
  private readonly cfg: RelayConfig;
  private readonly connections = new Map<string, Connection>();
  private readonly clientsByUser = new Map<string, Set<Connection>>();
  private readonly daemonByWorkspace = new Map<string, Connection>();
  private readonly proxyAlerts = new ProxyAlertNotifier({ push: pushToUser, ownerOf: workspaceOwnerId });
  private readonly accountAlerts = new AccountAlertNotifier({ push: pushToUser, ownerOf: workspaceOwnerId });
  /** hostId -> agent types that host demonstrably cannot spawn (learned from ENOENT). */
  private readonly hostMissingAgents = new Map<string, Set<string>>();

  /** Would offering `agentType` to this daemon just reproduce a spawn failure? */
  private hostCannotRun(conn: Connection, agentType: string | null | undefined): boolean {
    if (!agentType || !conn.hostId) return false;
    return this.hostMissingAgents.get(conn.hostId)?.has(agentType) ?? false;
  }
  private readonly subscribers = new Map<string, Set<Connection>>();
  /** Live presence roster for planning session collaborators (BOB-14). */
  private readonly presenceBySession = new Map<string, Map<string, SessionPresenceParticipant>>();
  private nextConnId = 0;
  private draining = false;
  private readonly messageQueues = new Set<Promise<void>>();

  private timeoutSweepTimer: NodeJS.Timeout | null = null;
  private reapTimer: NodeJS.Timeout | null = null;
  private pendingDeliveryTimer: NodeJS.Timeout | null = null;

  constructor(cfg: RelayConfig) {
    this.cfg = cfg;
    this.timeoutSweepTimer = setInterval(() => {
      this.sweepExpiredLeases().catch((err) => {
        console.error("[Relay] Lease sweep failed (will retry next interval):", err);
      });
    }, 15_000);
    this.reapTimer = setInterval(() => {
      this.reapOrphanedRuns().catch((err) => {
        console.error("[Relay] Orphan reaper failed (will retry next interval):", err);
      });
      this.sweepAbandonedApprovals().catch((err) => {
        console.error("[Relay] Abandoned-approval sweep failed (will retry next interval):", err);
      });
      this.reconcileTerminalRuns().catch((err) => {
        console.error("[Relay] Terminal-run reconciliation failed (will retry next interval):", err);
      });
    }, REAP_INTERVAL_MS);
    this.pendingDeliveryTimer = setInterval(() => {
      this.deliverPendingTick().catch((err) => {
        console.error("[Relay] Pending-session delivery failed (will retry next interval):", err);
      });
    }, PENDING_DELIVERY_INTERVAL_MS);
  }

  /**
   * Reap orphaned agent runs — the self-healing companion to the one-time
   * manual cleanup. A run in queued/running with a NULL session_id past the
   * grace period was never claimed by any runner (a claim attaches a session
   * immediately), so it is provably dead: terminalize it so it stops showing as
   * "active"/"running" in every pipeline view and count. `running` → interrupted
   * (it purported to be executing), `queued` → failed (it never started). Runs
   * WITH a session are untouched here — those are the lease sweep's job.
   */
  private async reapOrphanedRuns(): Promise<void> {
    const { runningCutoff, queuedCutoff } = orphanReapCutoffs();
    const reaped = await db
      .update(agentRuns)
      .set({
        status: sql`case when ${agentRuns.status} = 'running' then 'interrupted'::agent_run_status else 'failed'::agent_run_status end`,
        completedAt: new Date(),
        summary: sql`(coalesce(${agentRuns.summary}::jsonb, '{}'::jsonb) || jsonb_build_object('reaped', true, 'reap_reason', 'orphaned: active status with no session past grace'))::json`,
      })
      .where(
        and(
          isNull(agentRuns.sessionId),
          or(
            // running + no session → clearly stuck (short grace).
            and(eq(agentRuns.status, "running"), lt(agentRuns.createdAt, runningCutoff)),
            // queued + no session → may be waiting for a slot; long grace so a
            // concurrency-capped but alive run isn't false-failed.
            and(eq(agentRuns.status, "queued"), lt(agentRuns.createdAt, queuedCutoff)),
          ),
        ),
      )
      .returning({ id: agentRuns.id });
    if (reaped.length > 0) {
      console.log(
        `[Relay] Reaped ${reaped.length} orphaned run(s): active status with no session past grace`,
      );
    }
  }

  /**
   * Reconcile agent_runs that lag their session. The session is the source of
   * truth and applySessionStatus terminalizes the run inline when a session goes
   * terminal, but a dropped write / crash between the two commits can leave a run
   * stuck active while its session is already terminal — over-counting "what's
   * running" forever. This backstop finalizes the run to the status its
   * ALREADY-terminal session implies.
   *
   * Safe by construction: it only matches active runs whose session is terminal
   * (a live run's session is non-terminal, so it's never touched), only moves
   * active → terminal, and re-checks the run is still active in the UPDATE to
   * avoid stomping a status that moved between the read and the write.
   */
  private async reconcileTerminalRuns(): Promise<void> {
    const lagging = await db
      .select({ runId: agentRuns.id, sessionStatus: chatConversations.status })
      .from(agentRuns)
      .innerJoin(chatConversations, eq(agentRuns.sessionId, chatConversations.id))
      .where(
        and(
          inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
          inArray(chatConversations.status, [...TERMINAL_SESSION_STATUSES]),
        ),
      )
      .limit(200);

    let reconciled = 0;
    for (const row of lagging) {
      const target = reconciledRunStatus(row.sessionStatus);
      if (!target) continue;
      const res = await db
        .update(agentRuns)
        .set({
          status: sql`${target}::agent_run_status`,
          completedAt: new Date(),
          summary: sql`(coalesce(${agentRuns.summary}::jsonb, '{}'::jsonb) || jsonb_build_object('reconciled', true, 'reconcile_reason', 'session terminal, run lagged active'))::json`,
        })
        .where(
          and(
            eq(agentRuns.id, row.runId),
            inArray(agentRuns.status, [...ACTIVE_AGENT_RUN_STATUSES]),
          ),
        )
        .returning({ id: agentRuns.id });
      reconciled += res.length;
    }
    if (reconciled > 0) {
      console.log(
        `[Relay] Reconciled ${reconciled} run(s): session terminal but run lagged active`,
      );
    }
  }

  /**
   * Expire abandoned approvals so an unanswered prompt can't hold a slot
   * forever. See BLOCKED_ABANDON_MS for why this exists and why the grace is
   * long. Only `blocked` sessions whose last activity is past the grace are
   * touched; everything else — including a run that is merely quiet — is left
   * strictly alone.
   */
  private async sweepAbandonedApprovals(): Promise<void> {
    const cutoff = new Date(Date.now() - BLOCKED_ABANDON_MS).toISOString();
    const stale = await db
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.status, "blocked"),
          // lastActivityAt is set when the run parks; fall back to createdAt so
          // a row that never recorded activity can still age out.
          sql`coalesce(${chatConversations.lastActivityAt}, ${chatConversations.createdAt}) < ${cutoff}`,
        ),
      );

    for (const session of stale) {
      // Route through the single writer, and gate on the previous state still
      // being "blocked": if the human answered between the select and now, the
      // status has already moved and we must not stomp their live run.
      const result = await this.deriveAndWriteState(
        session.id,
        "interrupted",
        { interruptedAt: new Date().toISOString() },
        ["blocked"],
      );
      if (!result.applied) continue;

      // The parked run is real and still claims to be executing; the orphan
      // reaper can't see it because it HAS a session. Terminalize it here so
      // "what's running" stops lying.
      await db
        .update(agentRuns)
        .set({
          status: sql`'interrupted'::agent_run_status`,
          completedAt: new Date(),
          summary: sql`(coalesce(${agentRuns.summary}::jsonb, '{}'::jsonb) || jsonb_build_object('reaped', true, 'reap_reason', 'abandoned: approval unanswered past grace'))::json`,
        })
        .where(
          and(
            eq(agentRuns.sessionId, session.id),
            inArray(agentRuns.status, ["queued", "running", "blocked"]),
          ),
        );

      console.log(
        `[Relay] Expired abandoned approval for session ${session.id} (blocked, no answer in ${BLOCKED_ABANDON_MS / 3_600_000}h) — slot released`,
      );
    }
  }

  /**
   * Lease sweep — the run-level inactivity timeout is GONE. Silence never
   * means failure: the old 35-minute sweep marked long-quiet runs
   * failed/timeout, which is the exact false-death class the trust work
   * eliminates (a 40-minute compile inside a tool call is healthy). Liveness
   * now belongs to the runner lease: only a lease whose heartbeat is older
   * than the grace period moves that workspace's active sessions to
   * host_unknown — "lost contact, fate unknown", never "failed".
   */
  private async sweepExpiredLeases(): Promise<void> {
    const cfg = await db.query.gatewayConfig
      .findFirst()
      .catch(() => null as { leaseGraceMs: number } | null);
    const graceMs = cfg?.leaseGraceMs ?? 60_000;
    const cutoff = new Date(Date.now() - graceMs).toISOString();

    const expired = await db.query.runnerLeases.findMany({
      where: lt(runnerLeases.lastHeartbeatAt, cutoff),
    });

    for (const lease of expired) {
      // A live daemon connection for the workspace overrides a stale lease
      // row (belt over suspenders — its pings should have kept it fresh).
      if (this.daemonByWorkspace.has(lease.workspaceId)) continue;

      const sessions = await db
        .select({
          id: chatConversations.id,
          userId: chatConversations.userId,
          workItemId: chatConversations.workItemId,
          agentType: chatConversations.agentType,
        })
        .from(chatConversations)
        .leftJoin(repositories, eq(repositories.id, chatConversations.repositoryId))
        .where(
          and(
            inArray(chatConversations.status, [...SWEEP_ACTIVE_STATUSES]),
            // Resolve the session's workspace by repo OR by planning workspace,
            // so repo-less (ad-hoc/planning) sessions on a dead runner are not
            // stranded "running" forever (the old inactivity sweep that used to
            // catch them was deleted).
            or(
              eq(repositories.workspaceId, lease.workspaceId),
              eq(chatConversations.planningWorkspaceId, lease.workspaceId),
            ),
          ),
        );

      // Delete the expired lease AFTER resolving its sessions: a permanently
      // expired row must not be re-selected every 15s (that, plus the
      // same-state no-op above, is what stopped the infinite sweep churn). A
      // returning runner re-creates its lease via the hello upsert.
      await db.delete(runnerLeases).where(eq(runnerLeases.id, lease.id));

      for (const session of sessions) {
        const result = await this.deriveAndWriteState(session.id, "host_unknown");
        if (!result.applied) continue;
        console.log(
          `[Relay] Lease expired for workspace ${lease.workspaceId} (host ${lease.hostId}): session ${session.id} → host_unknown`,
        );
        await db
          .update(agentRuns)
          .set({ status: "host_unknown" })
          .where(eq(agentRuns.sessionId, session.id));

        // Distinct copy and severity: lost contact is NOT a death notice.
        // reArmOnConflict: gateway-originated transitions all use sourceSendSeq
        // -1, so the occurrence-unique key would suppress EVERY later
        // host_unknown for this session's lifetime. Re-arm a prior, already
        // resolved/seen alarm so a SECOND lost-contact (after recovery) still
        // notifies — the exact trust defect the 10-run gate resets on.
        // Best-effort here (enqueueTransition rethrows for the ack-gating
        // status path): a failed push for one session must not abort the sweep
        // for the rest. The next tick re-derives owed host_unknown pushes.
        try {
          await enqueueTransition({
            sessionId: session.id,
            userId: session.userId,
            transition: "host_unknown",
            sourceSendSeq: -1,
            reArmOnConflict: true,
            title: "Lost contact with host",
            body: `${lease.hostId}: contact lost — the run may still be going; not confirmed dead.`,
            data: {
              type: "session.host_unknown",
              sessionId: session.id,
              workItemId: session.workItemId ?? undefined,
              hostId: lease.hostId,
              transition: "host_unknown",
              sourceSendSeq: -1,
            },
            priority: "default",
          });
        } catch (err) {
          console.error(`[Relay] host_unknown enqueue failed for ${session.id}:`, err);
        }

        const subs = this.subscribers.get(session.id);
        if (subs) {
          for (const sub of subs) {
            this.send(sub, {
              type: "session_status_changed",
              sessionId: session.id,
              status: "host_unknown",
              agentType: session.agentType,
            });
          }
        }
      }
    }
  }

  /**
   * THE single writer for session status. Every status transition — daemon
   * reports, lease sweeps, reconciliation — funnels through here, inside a
   * per-row lock, with explicit precedence:
   *   - terminal states (completed/failed/error/interrupted/stopped) can
   *     never be downgraded to host_unknown;
   *   - a terminal state arriving AFTER host_unknown applies and is flagged
   *     corrective (the "lost contact" alarm gets retracted).
   * No other code path may write chatConversations.status.
   */
  private async deriveAndWriteState(
    sessionId: string,
    incoming: SessionStatus,
    extra?: Record<string, unknown>,
    onlyIfPrevIn?: string[],
  ): Promise<{ applied: boolean; previous: string | null; corrective: boolean }> {
    const TERMINAL: readonly string[] = TERMINAL_STATUSES;
    return await db.transaction(async (tx) => {
      const rows = await tx
        .select({ status: chatConversations.status })
        .from(chatConversations)
        .where(eq(chatConversations.id, sessionId))
        .for("update");
      const previous = rows[0]?.status ?? null;
      if (previous === null) return { applied: false, previous, corrective: false };

      // Same-state write is a no-op. Without this the lease sweep re-applies
      // host_unknown -> host_unknown every 15s forever (unbounded churn on the
      // exhaustion-prone Postgres box), and a redelivered status frame would
      // re-run non-idempotent side effects (e.g. duplicate activity rows).
      if (previous === incoming) {
        return { applied: false, previous, corrective: false };
      }

      if (onlyIfPrevIn && !onlyIfPrevIn.includes(previous)) {
        return { applied: false, previous, corrective: false };
      }
      // A terminal state is FINAL — nothing overwrites it. This blocks a
      // replayed session_claimed ("starting"), an adopted "running", or a
      // second differing terminal from resurrecting or flipping a finished run
      // (previously only host_unknown was guarded, so any non-terminal could
      // stomp a terminal — silent corruption). The intended terminal-retracts-
      // host_unknown case still works: host_unknown is non-terminal, so a
      // terminal arriving on top of it passes this guard and is corrective.
      if (TERMINAL.includes(previous)) {
        return { applied: false, previous, corrective: false };
      }
      if (previous === "stopping" && !TERMINAL.includes(incoming)) {
        return { applied: false, previous, corrective: false };
      }
      const corrective = previous === "host_unknown" && TERMINAL.includes(incoming);

      await tx
        .update(chatConversations)
        .set({ status: incoming, ...(extra ?? {}) })
        .where(eq(chatConversations.id, sessionId));
      return { applied: true, previous, corrective };
    });
  }

  async drain(timeoutMs = 10_000): Promise<void> {
    this.draining = true;
    if(this.timeoutSweepTimer) clearInterval(this.timeoutSweepTimer);
    if(this.reapTimer) clearInterval(this.reapTimer);
    if(this.pendingDeliveryTimer) clearInterval(this.pendingDeliveryTimer);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([Promise.all([...this.messageQueues]), new Promise<never>((_,reject) => {
      timeout = setTimeout(() => reject(new Error("Gateway message drain incomplete")), timeoutMs);
    })]); } finally { if(timeout) clearTimeout(timeout); }
  }

  handleConnection(ws: WebSocket): void {
    const id = `conn-${++this.nextConnId}`;
    const conn: Connection = {
      id,
      ws,
      kind: "unauth",
      userId: null,
      workspaceId: null,
      hostId: null,
      clientId: "",
      subscribedSessions: new Set(),
      heartbeatTimer: null,
      alive: true,
      workspaceSubscribed: false,
      workspaceSubscriptionVersion: 0,
    };
    this.connections.set(id, conn);

    // WS-level pong (response to our ping) marks connection alive
    ws.on("pong", () => {
      conn.alive = true;
    });

    // Process this connection's messages strictly in arrival order. Handlers
    // are async and hit the DB; without serialization a slow earlier message
    // (e.g. session_claimed's agent_runs bookkeeping) can finish after a later
    // one (session_status "running") and clobber its writes.
    let messageQueue: Promise<void> = Promise.resolve();
    ws.on("message", (data: Buffer | string) => {
      if (this.draining) return;
      conn.alive = true;
      const raw = typeof data === "string" ? data : data.toString();
      messageQueue = messageQueue.then(async () => {
        const msg = parseClientMessage(raw);
        if (!msg) {
          this.send(conn, createError("INVALID_MESSAGE", "Failed to parse message"));
          return;
        }
        try {
          await this.handleMessage(conn, msg);
        } catch (err) {
          console.error(`[Relay] Error handling ${msg.type} from ${id}:`, err);
          this.send(conn, createError("INTERNAL_ERROR", "Internal error"));
        }
      });
      const pending = messageQueue;
      this.messageQueues.add(pending);
      void pending.finally(() => this.messageQueues.delete(pending));
    });

    ws.on("close", () => {
      this.cleanupConnection(conn);
    });

    ws.on("error", (err: Error) => {
      console.error(`[Relay] WebSocket error on ${id}:`, err.message);
    });
  }

  /**
   * Push a session_available message to the daemon owning the given workspace.
   * Silently drops if no daemon is connected — the daemon will pick it up
   * from the DB on next connect.
   */
  async nudgeSession(input: NudgeInput): Promise<void> {
    await this.broadcastWorkspaceIdInvalidation(
      input.workspaceId,
      "work_item_dispatched",
      input.sessionId,
    );

    const daemon = this.daemonByWorkspace.get(input.workspaceId);
    if (!daemon) return;
    if (this.hostCannotRun(daemon, input.agentType)) {
      console.log(
        `[Relay] not nudging ${input.sessionId} to host ${daemon.hostId}: it cannot spawn "${input.agentType}" (stays pending)`,
      );
      return;
    }

    // The nudge payload (taskExecutor → /internal/nudge) carries no persona,
    // so read it off the session row like the tick-delivery path does. Without
    // this, nudge-delivered sessions ran with personaConfig undefined → the
    // runner picked permissionMode "prompt" → ACP agents (claude/grok) parked
    // "blocked" on their first tool call with nobody there to approve
    // (2026-08-21). DB is the source of truth for persona either way.
    let personaId = input.personaId;
    let personaConfig = input.personaConfig;
    if (!personaConfig) {
      try {
        const session = await db.query.chatConversations.findFirst({
          where: eq(chatConversations.id, input.sessionId),
          columns: { personaId: true, personaMetadata: true } as any,
        });
        const personaMetadata = (session as any)?.personaMetadata as Record<string, unknown> | null;
        personaId = personaId ?? ((session as any)?.personaId ?? undefined);
        if (personaMetadata) {
          personaConfig = {
            model: typeof personaMetadata.model === "string" ? personaMetadata.model : undefined,
            systemPrompt: typeof personaMetadata.systemPrompt === "string" ? personaMetadata.systemPrompt : undefined,
            allowedTools: Array.isArray(personaMetadata.allowedTools) ? personaMetadata.allowedTools as string[] : undefined,
            autonomyLevel: typeof personaMetadata.autonomyLevel === "string" ? personaMetadata.autonomyLevel : undefined,
            metadata: typeof personaMetadata.metadata === "object" ? personaMetadata.metadata as Record<string, unknown> : undefined,
          };
        }
      } catch (err) {
        console.warn(`[Relay] nudge persona lookup failed for ${input.sessionId}:`, err);
      }
    }

    let workItemId: string | undefined;
    let issueId: string | undefined;
    const ownedSession = await db.query.chatConversations.findFirst({
      where: eq(chatConversations.id, input.sessionId),
      columns: { workItemId: true, personaMetadata: true },
    });
    if (ownedSession?.workItemId) {
      const ownedItem = await db.query.workItems.findFirst({
        where: and(eq(workItems.id, ownedSession.workItemId), eq(workItems.workspaceId, input.workspaceId)),
        columns: { id: true, externalProvider: true, externalId: true },
      });
      if (!ownedItem) return;
      workItemId = ownedItem.id;
      issueId = ownedItem.externalProvider === "linear" ? ownedItem.externalId ?? undefined : undefined;
    }

    this.send(daemon, {
      type: "session_available",
      sessionId: input.sessionId,
      workspaceId: workItemId ? input.workspaceId : undefined,
      workItemId, issueId,
      ...(workItemId ? readTraceReportScope(ownedSession?.personaMetadata, workItemId, input.workspaceId) : {}),
      workingDirectory: input.workingDirectory,
      agentType: input.agentType,
      title: input.title,
      sessionType: input.sessionType ?? "execution",
      planningContext: input.planningContext as any,
      description: input.description,
      identifier: input.identifier,
      branch: input.branch,
      personaId,
      personaConfig,
    });
  }

  /**
   * Send a message to a running session's daemon via HTTP (server-to-server).
   * Used by the Worker for resumeBlockedTask and forwardIssueContextUpdate.
   * Returns true if the message was delivered, false if no daemon was found.
   */
  async sendToSession(sessionId: string, userId: string, message: string): Promise<boolean> {
    const rows = await db
      .select({
        sessionUserId: chatConversations.userId,
        workspaceId: repositories.workspaceId,
      })
      .from(chatConversations)
      .leftJoin(repositories, eq(repositories.id, chatConversations.repositoryId))
      .where(eq(chatConversations.id, sessionId))
      .limit(1);

    const row = rows[0];
    if (!row || row.sessionUserId !== userId) return false;

    const daemon = row.workspaceId
      ? this.daemonByWorkspace.get(row.workspaceId) ?? null
      : this.findDaemonForUser(userId);

    if (!daemon) return false;

    this.send(daemon, {
      type: "event",
      sessionId,
      seq: 0,
      eventType: "input",
      direction: "client",
      payload: { data: message },
      createdAt: new Date().toISOString(),
    });

    return true;
  }

  getStats() {
    return {
      connections: this.connections.size,
      browserCount: Array.from(this.connections.values()).filter((c) => c.kind === "browser").length,
      daemonCount: this.daemonByWorkspace.size,
      sessionSubscriptions: this.subscribers.size,
    };
  }

  async notifyWorkspaceEvent(input: {
    type: ServerWorkspaceInvalidationType;
    workspaceId: string;
    entityId?: string;
    payload?: Record<string, unknown>;
  }): Promise<void> {
    await this.broadcastWorkspaceIdInvalidation(
      input.workspaceId,
      input.type,
      input.entityId,
      input.payload,
    );

    // Session-level fan-out for collab features (BOB-14).
    if (input.entityId && input.type === "planning_collab_message") {
      const message = (input.payload?.message ?? input.payload) as
        | Record<string, unknown>
        | undefined;
      if (message && typeof message === "object") {
        this.broadcastToSessionSubscribers(input.entityId, {
          type: "collab_chat_message",
          sessionId: input.entityId,
          message: {
            id: typeof message.id === "string" ? message.id : undefined,
            clientMessageId:
              typeof message.clientMessageId === "string"
                ? message.clientMessageId
                : undefined,
            userId: String(message.userId ?? ""),
            displayName: String(
              message.userName ?? message.displayName ?? message.userId ?? "User",
            ),
            imageUrl:
              typeof message.userImage === "string"
                ? message.userImage
                : typeof message.imageUrl === "string"
                  ? message.imageUrl
                  : null,
            body: String(message.body ?? ""),
            createdAt: String(message.createdAt ?? new Date().toISOString()),
          },
        });
      }
    }

    if (input.entityId && input.type === "planning_artifact_updated") {
      const p = input.payload ?? {};
      this.broadcastToSessionSubscribers(input.entityId, {
        type: "artifact_updated",
        sessionId: input.entityId,
        artifactId: String(p.artifactId ?? ""),
        workItemId: String(p.workItemId ?? ""),
        contentVersion: Number(p.contentVersion ?? 1),
        lastEditedByUserId: String(p.lastEditedByUserId ?? ""),
        title: typeof p.title === "string" ? p.title : null,
        content: typeof p.content === "string" ? p.content : null,
        action: p.action === "created" ? "created" : "updated",
      });
    }
  }

  // ── Message dispatch ───────────────────────────────────────────────

  private async handleMessage(conn: Connection, msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case "hello":
        await this.handleHello(conn, msg);
        return;
      // Agent re-auth prompts/results originate on the daemon and are for the
      // operator's browser. Only a daemon may emit them: a browser forging one
      // could otherwise show a fake sign-in link to everyone in the workspace.
      case "agent_auth_prompt":
        if (conn.kind === "daemon" && conn.workspaceId) {
          await this.broadcastToWorkspace(conn.workspaceId, {
            type: "agent_auth_prompt",
            workspaceId: conn.workspaceId,
            requestId: msg.requestId,
            provider: msg.provider,
            kind: msg.kind,
            url: msg.url,
            code: msg.code,
            instructions: msg.instructions,
            tail: msg.tail,
          });
        }
        return;
      case "agent_auth_result":
        if (conn.kind === "daemon" && conn.workspaceId) {
          await this.broadcastToWorkspace(conn.workspaceId, {
            type: "agent_auth_result",
            workspaceId: conn.workspaceId,
            requestId: msg.requestId,
            provider: msg.provider,
            ok: msg.ok,
            status: msg.status,
            detail: msg.detail,
          });
        }
        return;
      // Same daemon-only guard as the auth prompts above: a browser forging a
      // dispatch_state could tell the whole workspace the runner is up when it
      // is not, which is precisely the lie the breaker exists to prevent.
      case "dispatch_state":
        if (conn.kind === "daemon" && conn.workspaceId) {
          await this.broadcastToWorkspace(conn.workspaceId, {
            type: "dispatch_state",
            workspaceId: conn.workspaceId,
            requestId: msg.requestId,
            ok: msg.ok,
            running: msg.running,
            detail: msg.detail,
          });
        }
        return;
      // Daemon-only for the same reason as dispatch_state: a browser forging a
      // proxy result could tell the workspace an account was re-enabled when
      // the proxy refused, which is exactly what the panel exists to show.
      case "proxy_control_result":
        if (conn.kind === "daemon" && conn.workspaceId) {
          this.settleControlAudit(conn.workspaceId, msg.requestId, msg.ok === true, typeof msg.detail === "string" ? msg.detail : undefined);
          await this.broadcastToWorkspace(conn.workspaceId, {
            type: "proxy_control_result",
            workspaceId: conn.workspaceId,
            requestId: msg.requestId,
            ok: msg.ok,
            detail: msg.detail,
          });
        }
        return;
      // Never broadcast: a sign-in `start` answer carries the provider's sign-in
      // URL. It goes back to the one request waiting for it, and only from a
      // daemon of that request's workspace.
      case "proxy_sign_in_result":
      case "proxy_logs_result":
      case "proxy_manage_result":
        if (conn.kind === "daemon" && conn.workspaceId) {
          this.settleProxyAnswer(conn.workspaceId, msg);
        }
        return;
      // BOB-76 token ledger. Daemon-only: the totals decide how much budget the
      // governor believes is left, so a browser must not be able to write them.
      case "budget_usage":
        if (conn.kind === "daemon" && conn.workspaceId) {
          await ingestBudgetUsage(db, budgetStore, { workspaceId: conn.workspaceId, hostId: conn.hostId ?? "unknown" }, msg)
            .catch((error) => console.error("[relay] budget_usage failed:", error instanceof Error ? error.message : error));
        }
        return;
      // Quota readings from the proxy host's poller. Daemon-only, like the
      // ledger: they decide how much budget the governor believes is left.
      case "budget_quota":
        if (conn.kind === "daemon" && conn.workspaceId) {
          await ingestQuotaSamples(db, budgetStore, { workspaceId: conn.workspaceId, hostId: conn.hostId ?? "unknown" }, msg)
            .catch((error) => console.error("[relay] budget_quota failed:", error instanceof Error ? error.message : error));
        }
        return;
      case "ping":
        this.send(conn, { type: "pong", ts: new Date().toISOString() });
        // Daemon pings double as liveness. The runner LEASE is the
        // authoritative signal (only the runner's own ping updates it);
        // workspaces.lastHeartbeat is kept fresh too for UI back-compat but
        // has other writers and must not be trusted for liveness.
        if (conn.kind === "daemon" && conn.workspaceId) {
          if (msg.hostSnapshot) {
            conn.hostSnapshot = msg.hostSnapshot;
            await this.broadcastHostSnapshot(conn.workspaceId, msg.hostSnapshot);
            // One push to the owner when the proxy stops serving; nothing per
            // heartbeat and nothing on recovery. Never blocks the heartbeat.
            void this.proxyAlerts.observe(conn.workspaceId, msg.hostSnapshot);
            // BOB-76: keep each distinct subscription meter reading. Never
            // blocks or fails the heartbeat.
            void ingestMeterSamples(db, budgetStore, { workspaceId: conn.workspaceId, hostId: conn.hostId ?? "unknown" }, msg.hostSnapshot)
              .catch((error) => console.error("[relay] budget meter samples failed:", error instanceof Error ? error.message : error));
            // Account history, and a push per quota threshold, expiring
            // token or failed refresh it records (once per state change).
            const alertWorkspace = conn.workspaceId;
            void ingestAccountStates(db, budgetStore, { workspaceId: alertWorkspace, hostId: conn.hostId ?? "unknown" }, msg.hostSnapshot).then(
              (events) =>
                this.accountAlerts
                  .notify(alertWorkspace, events)
                  .catch((error) => console.error("[relay] account alert pushes failed:", error instanceof Error ? error.message : error)),
              (error) => console.error("[relay] budget account states failed:", error instanceof Error ? error.message : error),
            );
          }
          await db
            .update(runnerLeases)
            .set({ lastHeartbeatAt: sql`now()` })
            .where(
              and(
                eq(runnerLeases.workspaceId, conn.workspaceId),
                eq(runnerLeases.hostId, conn.hostId ?? "unknown"),
              ),
            )
            .catch(() => {});
          await db
            .update(workspaces)
            .set({ lastHeartbeat: sql`now()` })
            .where(eq(workspaces.id, conn.workspaceId))
            .catch(() => {});
        }
        return;
    }

    if (conn.kind === "unauth") {
      this.send(conn, createError("NOT_AUTHENTICATED", "Must send hello first"));
      return;
    }

    // Helper: reject malformed sessionId before it reaches the DB, so a
    // corrupt id from any client surfaces as INVALID_SESSION_ID instead of a
    // Postgres 22P02 in the gateway logs.
    const requireUuid = (sessionId: unknown): boolean => {
      if (isUuid(sessionId)) return true;
      this.send(
        conn,
        createError("INVALID_SESSION_ID", "sessionId must be a UUID", String(sessionId)),
      );
      return false;
    };

    switch (msg.type) {
      case "subscribe":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "Subscribe is for browsers"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleSubscribe(conn, msg);
        return;
      case "unsubscribe":
        if (!requireUuid(msg.sessionId)) return;
        this.handleUnsubscribe(conn, msg);
        return;
      case "input":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "Input is for browsers"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleInput(conn, msg);
        return;
      case "stop_session":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "stop_session is for browsers"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleStopSession(conn, msg);
        return;
      case "approve":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "approve is for browsers"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleApprove(conn, msg);
        return;
      case "ack":
        // No-op in slim gateway: we persist every event synchronously.
        // The ack is informational — the browser's lastAckSeq is what matters on reconnect.
        return;
      case "session_claimed":
        if (conn.kind !== "daemon") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "session_claimed is for daemons"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleSessionClaimed(conn, msg);
        return;
      case "session_event":
        if (conn.kind !== "daemon") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "session_event is for daemons"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleSessionEvent(conn, msg);
        return;
      case "session_status":
        if (conn.kind !== "daemon") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "session_status is for daemons"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleSessionStatus(conn, msg);
        return;
      case "subscribe_workspace":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "subscribe_workspace is for browsers"));
          return;
        }
        await this.handleSubscribeWorkspace(conn, msg as ClientSubscribeWorkspace);
        return;
      case "unsubscribe_workspace":
        conn.workspaceSubscriptionVersion++;
        conn.workspaceSubscribed = false;
        conn.workspaceStatusFilter = undefined;
        return;
      case "run_view": {
        // Explicit foreground run-screen visibility — the honest instrument
        // for the "not watching" acceptance proxy (WS subscribes don't
        // count: background clients subscribe automatically).
        const rv = msg as unknown as { sessionId?: string };
        if (conn.kind === "browser" && isUuid(rv.sessionId)) {
          this.audit(conn.userId!, "observe.run_view", { sessionId: rv.sessionId });
        }
        return;
      }
      case "presence_update":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "presence_update is for browsers"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handlePresenceUpdate(conn, msg);
        return;
      case "collab_chat":
        if (conn.kind !== "browser") {
          this.send(conn, createError("INVALID_FOR_DEVICE", "collab_chat is for browsers"));
          return;
        }
        if (!requireUuid(msg.sessionId)) return;
        await this.handleCollabChat(conn, msg);
        return;
    }
  }

  // ── Hello / auth ───────────────────────────────────────────────────

  private async handleHello(conn: Connection, hello: ClientHello): Promise<void> {
    conn.clientId = hello.clientId;

    if (hello.deviceType === "daemon") {
      if (!hello.workspaceId) {
        this.send(conn, createError("AUTH_FAILED", "Daemon hello missing workspaceId", undefined, false));
        conn.ws.close();
        return;
      }
      const userId = await this.cfg.validateDaemonAuth(hello.token, hello.workspaceId);
      if (!userId) {
        this.send(conn, createError("AUTH_FAILED", "Invalid daemon credentials", undefined, false));
        conn.ws.close();
        return;
      }
      conn.kind = "daemon";
      conn.userId = userId;
      conn.workspaceId = hello.workspaceId;
      conn.hostId = hello.hostId ?? "unknown";
      conn.hostSnapshot = hello.hostSnapshot;

      // If another daemon was registered for this workspace, boot it.
      const existing = this.daemonByWorkspace.get(hello.workspaceId);
      if (existing && existing !== conn) {
        console.log(`[Relay] SUPERSEDING daemon ${existing.id} (clientId=${existing.clientId}) for workspace ${hello.workspaceId} — new daemon ${conn.id} (clientId=${hello.clientId})`);
        this.send(existing, createError("SUPERSEDED", "Another daemon connected for this workspace", undefined, false));
        existing.ws.close();
      } else {
        console.log(`[Relay] Daemon registered: ${conn.id} (clientId=${hello.clientId}) for workspace ${hello.workspaceId}`);
      }
      this.daemonByWorkspace.set(hello.workspaceId, conn);

      // Register/refresh the runner lease — the identity-backed liveness row
      // only this daemon's heartbeats may touch. connectorInstanceId changes
      // per runner start, letting adoption logic tell restart from reconnect.
      await db
        .insert(runnerLeases)
        .values({
          workspaceId: hello.workspaceId,
          hostId: conn.hostId ?? "unknown",
          connectorInstanceId: hello.connectorInstanceId ?? hello.clientId,
          daemonVersion: hello.daemonVersion,
        })
        .onConflictDoUpdate({
          target: [runnerLeases.workspaceId, runnerLeases.hostId],
          set: {
            connectorInstanceId: hello.connectorInstanceId ?? hello.clientId,
            daemonVersion: hello.daemonVersion,
            startedAt: sql`now()`,
            lastHeartbeatAt: sql`now()`,
          },
        })
        .catch((err) => {
          console.error("[Relay] runner lease upsert failed:", err);
        });

      // Update workspace heartbeat so the UI shows the node as online
      await db
        .update(workspaces)
        .set({ lastHeartbeat: sql`now()` })
        .where(eq(workspaces.id, hello.workspaceId));
    } else {
      // Browser (or other client types default to browser auth)
      const userId = await this.cfg.validateBrowserToken(hello.token);
      if (!userId) {
        this.send(conn, createError("AUTH_FAILED", "Invalid or expired token", undefined, true));
        conn.ws.close();
        return;
      }
      conn.kind = "browser";
      conn.userId = userId;

      let userSet = this.clientsByUser.get(userId);
      if (!userSet) {
        userSet = new Set();
        this.clientsByUser.set(userId, userSet);
      }
      userSet.add(conn);
    }

    conn.heartbeatTimer = setInterval(() => {
      if (!conn.alive) {
        console.log(`[Relay] Dead connection detected: ${conn.id} (${conn.kind})`);
        conn.ws.terminate();
        return;
      }
      conn.alive = false;
      conn.ws.ping();
    }, this.cfg.heartbeatIntervalMs);

    this.send(conn, {
      type: "hello_ok",
      gatewayTime: new Date().toISOString(),
      heartbeatIntervalMs: this.cfg.heartbeatIntervalMs,
      userId: conn.userId!,
    });

    // Send pending sessions on daemon connect (recovery for offline daemon)
    if (conn.kind === "daemon") {
      await this.deliverPendingSessionsToDaemon(conn);
    }
  }

  /**
   * Push every pending session for the daemon's user as a session_available.
   * Called on daemon connect AND periodically (deliverPendingTick) — the
   * periodic call is what makes dispatch reliable now that the CF Worker cannot
   * reach the gateway's /internal/nudge over HTTP (ws.blder.bot serves only the
   * WS upgrade; a Worker-side nudge silently no-ops). Without a live nudge, a
   * session created while the daemon is already connected would otherwise sit
   * pending until the next reconnect. Unclaimed offers retry after a short
   * cooldown because runners may decline at capacity. Claimed sessions leave
   * `status='pending'` and naturally drop out of the query; runners deduplicate
   * offers against their active executions.
   */
  private async deliverPendingSessionsToDaemon(conn: Connection): Promise<void> {
    if (conn.kind !== "daemon" || !conn.userId || !conn.workspaceId) return;
    if (!conn.deliveredSessions) conn.deliveredSessions = new Map<string, number>();

    const pending = await db.query.chatConversations.findMany({
      where: and(
        eq(chatConversations.status, "pending"),
        eq(chatConversations.userId, conn.userId),
      ),
    });
    const pendingIds = new Set(pending.map((session) => session.id));
    for (const id of conn.deliveredSessions.keys()) {
      if (!pendingIds.has(id)) conn.deliveredSessions.delete(id);
    }
    for (const session of pending) {
      const lastOffer = conn.deliveredSessions.get(session.id);
      if (lastOffer !== undefined && Date.now() - lastOffer < PENDING_OFFER_RETRY_MS) continue;
      // Don't re-offer work this host has already proven it can't spawn; leave
      // it pending for a daemon that can (see spawnFailureAgent).
      if (this.hostCannotRun(conn, session.agentType)) continue;
      const isPlanning = session.sessionType === "planning";

      // Enrich execution sessions with task context from work_items
      let description: string | undefined;
      let identifier: string | undefined;
      let branch: string | undefined;
      let issueId: string | undefined;
      if (!isPlanning && session.workItemId) {
        const wi = await db.query.workItems.findFirst({
          where: and(eq(workItems.id, session.workItemId), eq(workItems.workspaceId, conn.workspaceId)),
          columns: { description: true, externalProvider: true, externalId: true },
        });
        // Legacy sessions may contain a foreign item and a cached foreign title.
        // Do not deliver any part of that session to this workspace's daemon.
        if (!wi) continue;
        const taskRun = await db.query.taskRuns.findFirst({
          where: eq(taskRuns.sessionId, session.id),
          columns: { branch: true, workItemIdentifierSnapshot: true },
        });
        description = wi.description ?? undefined;
        issueId = wi.externalProvider === "linear" ? wi.externalId ?? undefined : undefined;
        identifier = taskRun?.workItemIdentifierSnapshot ?? undefined;
        branch = taskRun?.branch ?? undefined;
      }

      const personaMetadata = (session as any).personaMetadata as Record<string, unknown> | null;

      // Enrichment awaits can overlap another poll. Recheck and reserve the
      // cooldown synchronously before sending so overlapping ticks emit once.
      const latestOffer = conn.deliveredSessions.get(session.id);
      if (latestOffer !== undefined && Date.now() - latestOffer < PENDING_OFFER_RETRY_MS) continue;
      conn.deliveredSessions.set(session.id, Date.now());
      this.send(conn, {
        type: "session_available",
        sessionId: session.id,
        workspaceId: !isPlanning && session.workItemId ? conn.workspaceId : undefined,
        workItemId: !isPlanning ? session.workItemId ?? undefined : undefined,
        issueId,
        ...(!isPlanning && session.workItemId ? readTraceReportScope(session.personaMetadata, session.workItemId, conn.workspaceId) : {}),
        workingDirectory: session.workingDirectory ?? "",
        agentType: session.agentType,
        title: session.title ?? undefined,
        sessionType: isPlanning ? "planning" : "execution",
        planningContext:
          isPlanning &&
          (session as any).planningWorkspaceId &&
          (session as any).planningProjectId
            ? ({
                workspaceId: (session as any).planningWorkspaceId,
                projectId: (session as any).planningProjectId,
                projectName: (session as any).planningProjectName ?? "",
                launchContext: (session as any).planningLaunchContext ?? undefined,
              } as any)
            : undefined,
        description,
        identifier,
        branch,
        personaId: (session as any).personaId ?? undefined,
        personaConfig: personaMetadata ? {
          model: typeof personaMetadata.model === "string" ? personaMetadata.model : undefined,
          systemPrompt: typeof personaMetadata.systemPrompt === "string" ? personaMetadata.systemPrompt : undefined,
          allowedTools: Array.isArray(personaMetadata.allowedTools) ? personaMetadata.allowedTools as string[] : undefined,
          autonomyLevel: typeof personaMetadata.autonomyLevel === "string" ? personaMetadata.autonomyLevel : undefined,
          metadata: typeof personaMetadata.metadata === "object" ? personaMetadata.metadata as Record<string, unknown> : undefined,
        } : undefined,
      });
    }
  }

  /**
   * Periodic drain: push newly-pending sessions to each connected daemon. This
   * is the reliable path for auto-drain + manual dispatch — see
   * deliverPendingSessionsToDaemon for why the Worker nudge can't be relied on.
   */
  private async deliverPendingTick(): Promise<void> {
    for (const daemon of this.daemonByWorkspace.values()) {
      await this.deliverPendingSessionsToDaemon(daemon).catch((err) =>
        console.error("[Relay] pending-delivery failed for a daemon:", err),
      );
    }
  }

  // ── Browser subscribe ──────────────────────────────────────────────

  private async handleSubscribe(conn: Connection, sub: ClientSubscribe): Promise<void> {
    const session = await db.query.chatConversations.findFirst({
      where: eq(chatConversations.id, sub.sessionId),
    });

    if (!session) {
      this.send(conn, createError("SESSION_NOT_FOUND", `Session ${sub.sessionId} not found`, sub.sessionId));
      return;
    }

    const allowed = await this.canAccessSession(conn.userId!, session);
    if (!allowed) {
      this.send(conn, createError("ACCESS_DENIED", "Not authorized for this session", sub.sessionId));
      return;
    }

    // Register subscription
    let subs = this.subscribers.get(sub.sessionId);
    if (!subs) {
      subs = new Set();
      this.subscribers.set(sub.sessionId, subs);
    }
    subs.add(conn);
    conn.subscribedSessions.add(sub.sessionId);

    // Send subscribed confirmation
    this.send(conn, {
      type: "subscribed",
      sessionId: sub.sessionId,
      currentState: (session.status ?? "stopped") as SessionStatus,
      latestSeq: session.nextSeq - 1,
    });

    // Planning sessions: announce presence and send roster (BOB-14)
    if (session.sessionType === "planning") {
      await this.joinPresence(conn, sub.sessionId);
    }

    // Replay missed events
    if (sub.lastAckSeq < session.nextSeq - 1) {
      const events = await db.query.sessionEvents.findMany({
        where: and(
          eq(sessionEvents.sessionId, sub.sessionId),
          gt(sessionEvents.seq, sub.lastAckSeq),
        ),
        orderBy: asc(sessionEvents.seq),
        limit: REPLAY_LIMIT + 1,
      });

      const toReplay = events.slice(0, REPLAY_LIMIT);
      for (const event of toReplay) {
        this.send(conn, {
          type: "event",
          sessionId: event.sessionId,
          seq: event.seq,
          eventType: event.eventType as any,
          direction: event.direction as any,
          payload: event.payload,
          createdAt:
            (event.createdAt as unknown) instanceof Date
              ? (event.createdAt as unknown as Date).toISOString()
              : String(event.createdAt),
        });
      }

      if (events.length > REPLAY_LIMIT) {
        const lastSentSeq = toReplay[toReplay.length - 1]?.seq ?? sub.lastAckSeq;
        this.send(conn, {
          type: "replay_truncated",
          sessionId: sub.sessionId,
          oldestAvailableSeq: lastSentSeq,
        });

        // Trust-critical: output replay is capped, but the events that drive
        // the approval banner and status MUST NOT be dropped. A permission
        // request that is the 501st+ event since lastAckSeq would otherwise be
        // invisible — opening its push deep-link would show no approve/deny
        // controls. Re-send the tail lifecycle events (past the truncation
        // point) so the client always reconstructs the current pending-approval
        // and status state, even when the chatty output between them was cut.
        const lifecycle = await db.query.sessionEvents.findMany({
          where: and(
            eq(sessionEvents.sessionId, sub.sessionId),
            gt(sessionEvents.seq, lastSentSeq),
            inArray(sessionEvents.eventType, [
              "permission_request",
              "permission_resolved",
              "status_change",
            ]),
          ),
          orderBy: asc(sessionEvents.seq),
          limit: REPLAY_LIMIT,
        });
        for (const event of lifecycle) {
          this.send(conn, {
            type: "event",
            sessionId: event.sessionId,
            seq: event.seq,
            eventType: event.eventType as any,
            direction: event.direction as any,
            payload: event.payload,
            createdAt:
              (event.createdAt as unknown) instanceof Date
                ? (event.createdAt as unknown as Date).toISOString()
                : String(event.createdAt),
          });
        }

        // Cockpit state past the truncation point: the newest file_changes
        // snapshot and the check-run boundaries (run_started/run_finished/
        // skipped carry final per-phase counts; per-test events are chatty
        // and reconstructible from those). A wall that reloads mid-session
        // rebuilds its tile from these instead of showing stale early output.
        const cockpitState = await db.query.sessionEvents.findMany({
          where: and(
            eq(sessionEvents.sessionId, sub.sessionId),
            gt(sessionEvents.seq, lastSentSeq),
            or(
              eq(sessionEvents.eventType, "file_changes"),
              and(
                eq(sessionEvents.eventType, "check"),
                sql`coalesce(${sessionEvents.payload}->>'event', 'run_finished') in ('run_started','run_finished','skipped')`,
              ),
            ),
          ),
          orderBy: desc(sessionEvents.seq),
          limit: 40,
        });
        // cockpitState is newest-first: keep only the newest file_changes
        // snapshot, then send everything oldest-first.
        const newestFiles = cockpitState.find((e) => e.eventType === "file_changes");
        const toResend = cockpitState.filter((e) => e.eventType !== "file_changes" || e === newestFiles).reverse();
        for (const event of toResend) {
          this.send(conn, {
            type: "event",
            sessionId: event.sessionId,
            seq: event.seq,
            eventType: event.eventType as any,
            direction: event.direction as any,
            payload: event.payload,
            createdAt:
              (event.createdAt as unknown) instanceof Date
                ? (event.createdAt as unknown as Date).toISOString()
                : String(event.createdAt),
          });
        }
      }
    }
  }

  private handleUnsubscribe(conn: Connection, unsub: ClientUnsubscribe): void {
    const subs = this.subscribers.get(unsub.sessionId);
    if (subs) {
      subs.delete(conn);
      if (subs.size === 0) this.subscribers.delete(unsub.sessionId);
    }
    conn.subscribedSessions.delete(unsub.sessionId);
    this.leavePresence(conn, unsub.sessionId);
    this.send(conn, { type: "unsubscribed", sessionId: unsub.sessionId });
  }

  /**
   * Owner always has access. Planning sessions also allow workspace members
   * so multiple humans can collaborate (BOB-14).
   */
  private async canAccessSession(
    userId: string,
    session: {
      userId: string;
      sessionType?: string | null;
      planningWorkspaceId?: string | null;
      workItemId?: string | null;
    },
  ): Promise<boolean> {
    if (session.userId === userId) return true;
    if (session.sessionType !== "planning") return false;

    let workspaceId = session.planningWorkspaceId ?? null;
    if (!workspaceId && session.workItemId) {
      const wi = await db.query.workItems.findFirst({
        where: eq(workItems.id, session.workItemId),
        columns: { workspaceId: true },
      });
      workspaceId = wi?.workspaceId ?? null;
    }
    if (!workspaceId) return false;

    const membership = await db.query.workspaceMembers.findFirst({
      where: and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
      columns: { id: true },
    });
    return Boolean(membership);
  }

  private async joinPresence(conn: Connection, sessionId: string): Promise<void> {
    const now = new Date().toISOString();
    let displayName = conn.userId ?? "User";
    let imageUrl: string | null = null;
    try {
      const [row] = await db
        .select({ name: user.name, image: user.image })
        .from(user)
        .where(eq(user.id, conn.userId!))
        .limit(1);
      if (row?.name) displayName = row.name;
      imageUrl = row?.image ?? null;
    } catch {
      // Best-effort profile lookup
    }

    const participant: SessionPresenceParticipant = {
      userId: conn.userId!,
      clientId: conn.clientId || conn.id,
      displayName,
      imageUrl,
      focus: null,
      artifactId: null,
      cursor: null,
      joinedAt: now,
      lastSeenAt: now,
    };

    let roster = this.presenceBySession.get(sessionId);
    if (!roster) {
      roster = new Map();
      this.presenceBySession.set(sessionId, roster);
    }
    roster.set(conn.id, participant);

    // Snapshot for the joining client
    this.send(conn, {
      type: "presence_snapshot",
      sessionId,
      participants: Array.from(roster.values()),
    });

    // Notify others
    this.broadcastToSessionSubscribers(
      sessionId,
      {
        type: "presence_changed",
        sessionId,
        change: "join",
        participant,
      },
      conn,
    );
  }

  private leavePresence(conn: Connection, sessionId: string): void {
    const roster = this.presenceBySession.get(sessionId);
    if (!roster) return;
    const participant = roster.get(conn.id);
    if (!participant) return;
    roster.delete(conn.id);
    if (roster.size === 0) this.presenceBySession.delete(sessionId);

    this.broadcastToSessionSubscribers(sessionId, {
      type: "presence_changed",
      sessionId,
      change: "leave",
      participant: {
        ...participant,
        lastSeenAt: new Date().toISOString(),
      },
    });
  }

  private async handlePresenceUpdate(
    conn: Connection,
    msg: ClientPresenceUpdate,
  ): Promise<void> {
    if (!conn.subscribedSessions.has(msg.sessionId)) {
      this.send(
        conn,
        createError("NOT_SUBSCRIBED", "Subscribe before sending presence", msg.sessionId),
      );
      return;
    }

    let roster = this.presenceBySession.get(msg.sessionId);
    if (!roster) {
      roster = new Map();
      this.presenceBySession.set(msg.sessionId, roster);
    }

    const existing = roster.get(conn.id);
    const now = new Date().toISOString();
    const participant: SessionPresenceParticipant = {
      userId: conn.userId!,
      clientId: conn.clientId || conn.id,
      displayName: msg.displayName ?? existing?.displayName ?? conn.userId ?? "User",
      imageUrl: msg.imageUrl !== undefined ? msg.imageUrl : existing?.imageUrl ?? null,
      focus: msg.focus !== undefined ? msg.focus : existing?.focus ?? null,
      artifactId:
        msg.artifactId !== undefined ? msg.artifactId : existing?.artifactId ?? null,
      cursor: msg.cursor !== undefined ? msg.cursor : existing?.cursor ?? null,
      joinedAt: existing?.joinedAt ?? now,
      lastSeenAt: now,
    };
    roster.set(conn.id, participant);

    this.broadcastToSessionSubscribers(msg.sessionId, {
      type: "presence_changed",
      sessionId: msg.sessionId,
      change: "update",
      participant,
    });
  }

  private async handleCollabChat(
    conn: Connection,
    msg: ClientCollabChat,
  ): Promise<void> {
    if (!conn.subscribedSessions.has(msg.sessionId)) {
      this.send(
        conn,
        createError("NOT_SUBSCRIBED", "Subscribe before sending collab chat", msg.sessionId),
      );
      return;
    }

    const body = typeof msg.body === "string" ? msg.body.trim() : "";
    if (!body || body.length > 4000) {
      this.send(
        conn,
        createError("INVALID_MESSAGE", "Collab chat body must be 1–4000 chars", msg.sessionId),
      );
      return;
    }

    // Live fan-out only — persistence is owned by planSession.sendMessage (tRPC).
    // Clients should call tRPC for durable storage; this path keeps latency low
    // for co-present collaborators when the UI also posts optimistically.
    this.broadcastToSessionSubscribers(msg.sessionId, {
      type: "collab_chat_message",
      sessionId: msg.sessionId,
      message: {
        clientMessageId: msg.clientMessageId,
        userId: conn.userId!,
        displayName: msg.displayName ?? conn.userId ?? "User",
        imageUrl: msg.imageUrl ?? null,
        body,
        createdAt: new Date().toISOString(),
      },
    });
  }

  private broadcastToSessionSubscribers(
    sessionId: string,
    message: ServerMessage,
    except?: Connection,
  ): void {
    const subs = this.subscribers.get(sessionId);
    if (!subs) return;
    for (const c of subs) {
      if (except && c.id === except.id) continue;
      this.send(c, message);
    }
  }

  // ── Browser input → daemon ─────────────────────────────────────────

  private async handleInput(conn: Connection, input: ClientInput): Promise<void> {
    // Load session + its workspace via repository join.
    // (worktrees doesn't carry workspaceId directly — the workspace lives on
    // the repository row, and chatConversations has repositoryId, so we join
    // chatConversations → repositories to get the session's workspace.)
    const rows = await db
      .select({
        sessionUserId: chatConversations.userId,
        sessionType: chatConversations.sessionType,
        planningWorkspaceId: chatConversations.planningWorkspaceId,
        workItemId: chatConversations.workItemId,
        workspaceId: repositories.workspaceId,
      })
      .from(chatConversations)
      .leftJoin(repositories, eq(repositories.id, chatConversations.repositoryId))
      .where(eq(chatConversations.id, input.sessionId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      this.send(conn, createError("SESSION_NOT_FOUND", "Session not found", input.sessionId));
      return;
    }

    const allowed = await this.canAccessSession(conn.userId!, {
      userId: row.sessionUserId,
      sessionType: row.sessionType,
      planningWorkspaceId: row.planningWorkspaceId,
      workItemId: row.workItemId,
    });
    if (!allowed) {
      this.send(conn, createError("SESSION_NOT_FOUND", "Session not found", input.sessionId));
      return;
    }

    // Look up the daemon for this session's workspace.
    // Prefer planningWorkspaceId (planning sessions), then repository workspace,
    // then owner-user daemon fallback.
    const planningWs = row.planningWorkspaceId;
    const daemon = planningWs
      ? this.daemonByWorkspace.get(planningWs) ?? null
      : row.workspaceId
        ? this.daemonByWorkspace.get(row.workspaceId) ?? null
        : this.findDaemonForUser(row.sessionUserId);

    if (!daemon) {
      this.send(
        conn,
        createError("DAEMON_OFFLINE", "No daemon online for this session", input.sessionId, true),
      );
      return;
    }

    this.send(daemon, {
      type: "event",
      sessionId: input.sessionId,
      seq: 0, // input events aren't persisted with a seq; daemon ignores seq field here
      eventType: "input",
      direction: "client",
      payload: { data: input.data, clientInputId: input.clientInputId },
      createdAt: new Date().toISOString(),
    });

    this.audit(conn.userId!, "control.input", { sessionId: input.sessionId });

    // Ack to the browser
    this.send(conn, {
      type: "input_ack",
      sessionId: input.sessionId,
      clientInputId: input.clientInputId,
      acceptedSeq: 0,
    });
  }

  // ── Audit ──────────────────────────────────────────────────────────

  /**
   * Audit trail on the control plane: every control action (stop, approve,
   * input) and every explicit run observation writes an event_log row —
   * user, action, session, timestamp. Observation events double as the
   * measurement instrument for the "not watching" acceptance proxy.
   * Best-effort: an audit failure must never block the action itself.
   */
  private audit(
    userId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): void {
    void db
      .insert(eventLog)
      .values({ userId, eventType, payload })
      .catch((err) => console.error(`[Relay] audit write failed (${eventType}):`, err));
  }

  // ── Browser approve → daemon ───────────────────────────────────────

  /**
   * Resolve a pending permission_request on a blocked run. Same ownership
   * and routing rules as input; the daemon enforces exactly-once resolution
   * per requestId, so a double-tapped approve is harmless.
   */
  private async handleApprove(conn: Connection, msg: ClientApprove): Promise<void> {
    // Validate the decision at the trust boundary (parseClientMessage does not).
    // Anything other than an explicit allow/deny is rejected rather than
    // forwarded — the runner defaults unknown decisions to deny, but a garbage
    // requestId/message should not reach the agent control channel unchecked.
    if (msg.decision !== "allow" && msg.decision !== "deny") {
      this.send(conn, createError("INVALID_MESSAGE", "decision must be allow or deny", msg.sessionId));
      return;
    }
    if (typeof msg.requestId !== "string" || msg.requestId.length === 0 || msg.requestId.length > 200) {
      this.send(conn, createError("INVALID_MESSAGE", "invalid requestId", msg.sessionId));
      return;
    }
    if (msg.message !== undefined && (typeof msg.message !== "string" || msg.message.length > 2000)) {
      this.send(conn, createError("INVALID_MESSAGE", "invalid message", msg.sessionId));
      return;
    }

    const rows = await db
      .select({
        sessionUserId: chatConversations.userId,
        workspaceId: repositories.workspaceId,
      })
      .from(chatConversations)
      .leftJoin(repositories, eq(repositories.id, chatConversations.repositoryId))
      .where(eq(chatConversations.id, msg.sessionId))
      .limit(1);

    const row = rows[0];
    if (!row || row.sessionUserId !== conn.userId) {
      this.send(conn, createError("SESSION_NOT_FOUND", "Session not found", msg.sessionId));
      return;
    }

    const daemon = row.workspaceId
      ? this.daemonByWorkspace.get(row.workspaceId) ?? null
      : this.findDaemonForUser(conn.userId!);

    if (!daemon) {
      this.send(
        conn,
        createError("DAEMON_OFFLINE", "No daemon online for this session", msg.sessionId, true),
      );
      return;
    }

    this.send(daemon, {
      type: "event",
      sessionId: msg.sessionId,
      seq: 0,
      eventType: "approval" as never,
      direction: "client",
      payload: {
        requestId: msg.requestId,
        decision: msg.decision,
        ...(msg.message ? { message: msg.message } : {}),
        clientInputId: msg.clientInputId,
      },
      createdAt: new Date().toISOString(),
    });
    this.audit(conn.userId!, "control.approve", {
      sessionId: msg.sessionId,
      requestId: msg.requestId,
      decision: msg.decision,
    });

    this.send(conn, {
      type: "input_ack",
      sessionId: msg.sessionId,
      clientInputId: msg.clientInputId,
      acceptedSeq: 0,
    });
  }

  private findDaemonForUser(userId: string): Connection | null {
    for (const daemon of this.daemonByWorkspace.values()) {
      if (daemon.userId === userId) return daemon;
    }
    return null;
  }

  // ── Stop a running session ─────────────────────────────────────────

  private async handleStopSession(conn: Connection, msg: ClientStopSession): Promise<void> {
    const result = await this.requestSessionStop(conn.userId!, msg.sessionId);
    if (result === "not_found") {
      this.send(conn, createError("SESSION_NOT_FOUND", "Session not found", msg.sessionId));
      return;
    }
    if (!result.delivered) {
      this.send(conn, createError("STOP_NOT_DELIVERED", "Stop is recorded; waiting for the daemon to reconnect", msg.sessionId));
      return;
    }
    // Ack that the stop was accepted; the daemon's terminal session_status
    // report ("interrupted") is what finalizes state for all subscribers.
    this.send(conn, { type: "session_stopped", sessionId: msg.sessionId });
  }

  /**
   * Ask the daemon running this session to kill its agent process.
   * Shared by the browser `stop_session` frame and POST /internal/session-stop
   * (the tRPC session.stop path). Disconnection cannot prove process exit.
   * Persist stopping until a reconnect delivers cancellation and a terminal ACK follows.
   */
  async requestSessionStop(
    userId: string,
    sessionId: string,
  ): Promise<"not_found" | { delivered: boolean }> {
    const rows = await db
      .select({
        sessionUserId: chatConversations.userId,
        workspaceId: repositories.workspaceId,
      })
      .from(chatConversations)
      .leftJoin(repositories, eq(repositories.id, chatConversations.repositoryId))
      .where(eq(chatConversations.id, sessionId))
      .limit(1);

    const row = rows[0];
    if (!row || row.sessionUserId !== userId) return "not_found";

    // Includes blocked/host_unknown so a paused or lost run can actually be
    // stopped — otherwise the onlyIfPrevIn guard rejects the transition and the
    // session pins forever while the UI reports the stop succeeded.
    const activeStatuses = [...STOPPABLE_STATUSES];
    const daemon = row.workspaceId
      ? this.daemonByWorkspace.get(row.workspaceId) ?? null
      : this.findDaemonForUser(userId);

    if (daemon) {
      await this.deriveAndWriteState(sessionId, "stopping", undefined, activeStatuses);
      this.audit(userId, "control.stop", { sessionId });
      this.send(daemon, { type: "session_stop", sessionId });
      console.log(`[Relay] Stop relayed to daemon for session ${sessionId}`);
      return { delivered: true };
    }

    await this.deriveAndWriteState(
      sessionId,
      "stopping",
      undefined,
      activeStatuses,
    );
    console.log(`[Relay] Stop for session ${sessionId}: no daemon online, cancellation awaits reconnect`);
    return { delivered: false };
  }

  // ── Daemon session_claimed ─────────────────────────────────────────

  private async handleSessionClaimed(conn: Connection, claim: ClientSessionClaimed): Promise<void> {
    // Ownership check, then the single-writer path (pending → starting).
    const owned = await db.query.chatConversations.findFirst({
      where: and(
        eq(chatConversations.id, claim.sessionId),
        eq(chatConversations.userId, conn.userId!),
      ),
      columns: { id: true, status: true },
    });
    if (!owned) return;
    if (owned.status === "stopping") {
      this.send(conn, { type: "session_stop", sessionId: claim.sessionId });
      return;
    }

    // Idempotent claim: session_claimed is journaled with a send-seq and
    // replayed on reconnect, but (unlike event/status envelopes) the gateway
    // does not ack/dedup it. If this session already has an agent_runs row it
    // was already claimed, so a replay must NOT reset status to "starting" or
    // insert a duplicate dashboard row.
    const existingRun = await db.query.agentRuns.findFirst({
      where: eq(agentRuns.sessionId, claim.sessionId),
      columns: { id: true },
    });
    if (existingRun) return;

    await this.deriveAndWriteState(claim.sessionId, "starting");

    // Update associated task_run to "running" and work_item to "in_progress"
    const taskRun = await db.query.taskRuns.findFirst({
      where: eq(taskRuns.sessionId, claim.sessionId),
      columns: { id: true, workItemId: true },
    });
    if (taskRun) {
      await db
        .update(taskRuns)
        .set({ status: "running" })
        .where(eq(taskRuns.id, taskRun.id));

      if (taskRun.workItemId) {
        await db
          .update(workItems)
          .set({ status: "in_progress" })
          .where(eq(workItems.id, taskRun.workItemId));
      }
    }

    // Bridge: create agent_runs row for dashboard visibility
    if (conn.workspaceId) {
      const session = await db.query.chatConversations.findFirst({
        where: eq(chatConversations.id, claim.sessionId),
        columns: { id: true, title: true, agentType: true, workItemId: true, personaMetadata: true },
      });
      if (session) {
        // agent_runs.tenant_id is NOT NULL. Resolve (and self-heal) the
        // workspace's tenant instead of silently skipping the insert — a
        // tenant-less workspace used to drop every run from the dashboard.
        const tenantId = await this.resolveWorkspaceTenantId(conn.workspaceId);
        if (tenantId) {
          await registerSessionAgentRun(db, {
            sessionId: session.id,
            workItemId: session.workItemId ?? session.title ?? session.id,
            workspaceId: conn.workspaceId,
            tenantId,
            agentType: session.agentType ?? "claude",
            agentConfig: (session as any).personaMetadata ?? undefined,
            status: "running",
            startedAt: new Date(),
          });
        } else {
          console.warn(
            `[Relay] Could not resolve a tenant for workspace ${conn.workspaceId}; ` +
              `agent run for session ${session.id} will NOT appear on the dashboard. ` +
              `Backfill workspaces.tenant_id for this workspace.`,
          );
        }
      }
    }
  }

  /**
   * Return the tenant id for a workspace, healing tenant-less workspaces.
   *
   * Older workspaces created through the UI had no tenant (workspace.create
   * didn't assign one), which meant agent_runs — gated on a NOT NULL tenant_id —
   * were never recorded. When we hit one, resolve the owner's tenant (or create
   * a personal tenant for them) and backfill workspaces.tenant_id so this only
   * happens once per workspace.
   */
  private async resolveWorkspaceTenantId(workspaceId: string): Promise<string | null> {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, workspaceId),
      columns: { tenantId: true, ownerUserId: true },
    });
    if (!workspace) return null;
    if (workspace.tenantId) return workspace.tenantId;

    const ownerUserId = workspace.ownerUserId;
    if (!ownerUserId) return null;

    // Prefer an existing tenant the owner already belongs to.
    let tenantId: string | null = null;
    const existing = await db.query.tenantMembers.findFirst({
      where: eq(tenantMembers.userId, ownerUserId),
      columns: { tenantId: true },
    });
    tenantId = existing?.tenantId ?? null;

    // Otherwise create a personal tenant for the owner.
    if (!tenantId) {
      const slug = ownerUserId.replace(/[^a-z0-9-]/g, "-").slice(0, 64);
      try {
        const [tenant] = await db
          .insert(tenants)
          .values({ name: slug, slug, plan: "free" })
          .onConflictDoNothing()
          .returning({ id: tenants.id });
        if (tenant) {
          tenantId = tenant.id;
          await db
            .insert(tenantMembers)
            .values({ tenantId: tenant.id, userId: ownerUserId, role: "owner" })
            .onConflictDoNothing();
        }
      } catch (err) {
        console.warn(`[Relay] Tenant creation failed for workspace ${workspaceId}:`, err);
      }
      if (!tenantId) {
        const after = await db.query.tenantMembers.findFirst({
          where: eq(tenantMembers.userId, ownerUserId),
          columns: { tenantId: true },
        });
        tenantId = after?.tenantId ?? null;
      }
    }

    if (tenantId) {
      // Backfill so future claims skip all of the above.
      await db
        .update(workspaces)
        .set({ tenantId })
        .where(eq(workspaces.id, workspaceId));
    }

    return tenantId;
  }

  private async ingestPlanningDrafts(event: ClientSessionEvent): Promise<void> {
    if (event.eventType !== "planning_drafts") return;
    // Drafts and their board issues are written before the ack. A crash leaves
    // the frame unacked. The issue id makes the retry skip createIssue.
    const result = await syncSessionPlanningDrafts(event.sessionId, event.payload);
    const committed = await commitSessionPlanningIssues(event.sessionId);
    if (result.changed && result.workspaceId) {
      await this.broadcastWorkspaceIdInvalidation(
        result.workspaceId,
        "planning_session_produced_drafts",
        event.sessionId,
        {
          action: result.created > 0 ? "created" : "updated",
          draftIds: result.draftIds,
          projectId: result.projectId,
        },
      );
    }
    if (committed.committed > 0 && committed.workspaceId) {
      await this.broadcastWorkspaceIdInvalidation(
        committed.workspaceId,
        "planning_session_produced_tasks",
        event.sessionId,
        {
          committed: committed.committed,
          taskIds: committed.tasks.map((task) => task.taskId),
          draftIds: committed.tasks.map((task) => task.draftId),
        },
      );
    }
    if (committed.retry) {
      throw new Error(
        `Planning issues for session ${event.sessionId} will be retried`,
      );
    }
  }

  // ── Daemon session_event → persist + fan out ───────────────────────

  /**
   * Envelope-protocol ingest: transactionally persist a daemon frame keyed by
   * its runner send-seq, then ack. The transaction makes persist-then-ack
   * atomic — an ack is only ever sent for a committed row, so the runner can
   * safely truncate its disk journal on ack. Redelivery (the runner replaying
   * after a partition) is detected by the (sessionId, sendSeq) unique key and
   * acked without a second row or a second fan-out.
   */
  private async persistEnvelopeEvent(
    conn: Connection,
    sessionId: string,
    sendSeq: number,
    eventType: string,
    direction: string,
    payload: Record<string, unknown>,
  ): Promise<{ kind: "inserted"; seq: number } | { kind: "duplicate" } | { kind: "denied" }> {
    return await db.transaction(async (tx) => {
      // Authorize duplicate receipts too; a guessed session/send-seq must not
      // acknowledge another principal's event. Redelivery does not burn a seq.
      const existing = await tx
        .select({ id: sessionEvents.id })
        .from(sessionEvents)
        .leftJoin(chatConversations, eq(chatConversations.id, sessionEvents.sessionId))
        .where(
          and(
            eq(sessionEvents.sessionId, sessionId),
            eq(sessionEvents.sendSeq, sendSeq),
            eq(chatConversations.userId, conn.userId!),
          ),
        )
        .limit(1);
      if (existing.length > 0) return { kind: "duplicate" as const };

      const updated = await tx
        .update(chatConversations)
        .set({
          nextSeq: sql`${chatConversations.nextSeq} + 1`,
          lastActivityAt: sql`now()`,
        })
        .where(
          and(
            eq(chatConversations.id, sessionId),
            eq(chatConversations.userId, conn.userId!),
          ),
        )
        .returning({ newNextSeq: chatConversations.nextSeq });
      if (updated.length === 0) return { kind: "denied" as const };

      const seq = updated[0]!.newNextSeq - 1;
      // The unique index still guards a concurrent race on the same sendSeq:
      // the loser's insert aborts the transaction, the runner redelivers, and
      // the redelivery hits the duplicate check above.
      await tx.insert(sessionEvents).values({
        sessionId,
        seq,
        sendSeq,
        direction,
        eventType,
        payload,
      });
      return { kind: "inserted" as const, seq };
    });
  }

  private async handleSessionEvent(conn: Connection, event: ClientSessionEvent): Promise<void> {
    let seq: number;

    if (typeof event.sendSeq === "number") {
      // Envelope path: durable persist, then ack, then fan out.
      const result = await this.persistEnvelopeEvent(
        conn,
        event.sessionId,
        event.sendSeq,
        event.eventType,
        event.direction,
        event.payload,
      );
      if (result.kind === "denied") {
        this.send(
          conn,
          createError("ACCESS_DENIED", "Cannot emit events for this session", event.sessionId),
        );
        return;
      }
      // Drafts are written before the ack. A crash here leaves the frame
      // unacked, and the retry is idempotent, so the task list is not lost.
      await this.ingestPlanningDrafts(event);
      this.send(conn, {
        type: "event_ack",
        sessionId: event.sessionId,
        sendSeq: event.sendSeq,
      });
      if (result.kind === "duplicate") return; // already persisted + fanned out
      seq = result.seq;
    } else {
      // Legacy (no sendSeq) path: batched writer, fire-and-forget durability.
      // Atomic increment with RETURNING — fuses the auth check into the WHERE
      // clause and avoids the read-then-write race that caused duplicate seq
      // values under burst.
      const updated = await db
        .update(chatConversations)
        .set({
          nextSeq: sql`${chatConversations.nextSeq} + 1`,
          lastActivityAt: sql`now()`,
        })
        .where(
          and(
            eq(chatConversations.id, event.sessionId),
            eq(chatConversations.userId, conn.userId!),
          ),
        )
        .returning({ newNextSeq: chatConversations.nextSeq });

      if (updated.length === 0) {
        this.send(
          conn,
          createError("ACCESS_DENIED", "Cannot emit events for this session", event.sessionId),
        );
        return;
      }

      // The returned value is AFTER increment, so the seq we use is (new - 1)
      seq = updated[0]!.newNextSeq - 1;

      const record: SessionEventRecord = {
        sessionId: event.sessionId,
        seq,
        direction: event.direction,
        eventType: event.eventType,
        payload: event.payload,
      };

      await this.cfg.persistEvent(record);
      await this.ingestPlanningDrafts(event);
    }

    // Fan out to all subscribers of this session
    const subs = this.subscribers.get(event.sessionId);
    if (subs) {
      const forwarded: ServerMessage = {
        type: "event",
        sessionId: event.sessionId,
        seq,
        eventType: event.eventType,
        direction: event.direction,
        payload: event.payload,
        createdAt: new Date().toISOString(),
      };
      for (const sub of subs) {
        this.send(sub, forwarded);
      }
    }

    const session = await db.query.chatConversations.findFirst({
      where: eq(chatConversations.id, event.sessionId),
    });
    if (!session || session.userId !== conn.userId) return;

    const planningCounts = session.sessionType === "planning"
      ? (await this.getPlanningDraftCounts([session.id])).get(session.id) ?? {
          draftCount: 0,
          producedTaskCount: 0,
        }
      : {
          draftCount: undefined,
          producedTaskCount: undefined,
        };

    await this.broadcastWorkspaceSessionStatusChanged(
      conn.userId!,
      session,
      session.status as SessionStatus,
      planningCounts,
    );
    await this.broadcastWorkspaceInvalidation(
      conn.userId!,
      session,
      "session_event_appended",
    );
  }

  // ── Daemon session_status → update DB + notify subscribers ─────────

  private async handleSessionStatus(conn: Connection, msg: ClientSessionStatus): Promise<void> {
    if (typeof msg.sendSeq === "number") {
      // Envelope path: the status transition itself becomes a durable
      // status_change event row so completion can never be lost.
      //
      // Ordering is load-bearing: persist -> APPLY -> ack. The ack certifies
      // both durability AND that the side effects (status column, work-item
      // sync, terminal/blocked push) ran. If the gateway crashes or a DB error
      // throws between persist and apply, no ack is sent, so the runner
      // redelivers; the redelivered (duplicate) frame RE-RUNS applySessionStatus
      // (idempotent — deriveAndWriteState precedence + the outbox occurrence
      // key make re-application a no-op) instead of the old early-return that
      // permanently dropped the transition. Acking before applying was the bug.
      const result = await this.persistEnvelopeEvent(
        conn,
        msg.sessionId,
        msg.sendSeq,
        "status_change",
        "system",
        { status: msg.status, ...(msg.summary ? { summary: msg.summary } : {}) },
      );
      if (result.kind === "denied") {
        this.send(
          conn,
          createError("ACCESS_DENIED", "Cannot report status for this session", msg.sessionId),
        );
        return;
      }
      // Applies on both first delivery and redelivery. A throw here propagates
      // to the message-queue catch, which sends INTERNAL_ERROR and NO ack, so
      // the runner keeps the frame and redelivers.
      await this.applySessionStatus(conn, msg);
      this.send(conn, {
        type: "event_ack",
        sessionId: msg.sessionId,
        sendSeq: msg.sendSeq,
      });
      return;
    }
    await this.applySessionStatus(conn, msg);
  }

  /**
   * Side effects of a session status transition: status columns, task/work-item
   * mapping, PR recording, activity rows, terminal pushes, subscriber fan-out.
   * Runs exactly once per envelope occurrence (handleSessionStatus dedups).
   */
  private async applySessionStatus(
    conn: Connection,
    msg: {
      sessionId: string;
      status: SessionStatus;
      summary?: Record<string, unknown>;
      sendSeq?: number;
    },
  ): Promise<void> {
    const session = await db.query.chatConversations.findFirst({
      where: eq(chatConversations.id, msg.sessionId),
    });
    if (!session || session.userId !== conn.userId) return;
    if (session.status === "stopping" && !TERMINAL_STATUSES.includes(msg.status as typeof TERMINAL_STATUSES[number])) {
      this.send(conn, { type: "session_stop", sessionId: msg.sessionId });
      return;
    }

    // Extract a human-readable failure reason from the daemon's summary so it
    // can be surfaced in the UI (chatConversations.lastError) rather than being
    // buried in an error session_event nobody renders.
    const summary = (msg as any).summary as
      | {
          code?: string;
          error?: string;
          reason?: string;
          message?: string;
          phase?: string;
          modelStarted?: boolean;
          retryable?: boolean;
          pullRequestUrl?: string;
          branch?: string;
          baseBranch?: string;
        }
      | undefined;
    const errorMessage =
      summary?.error ?? summary?.message ?? summary?.reason ?? undefined;
    const isError = msg.status === "error" || msg.status === "failed";
    const branchAdmissionBlocked = isError && summary?.code === "INVALID_BRANCH" &&
      summary.phase === "worktree_admission" && summary.modelStarted === false && summary.retryable === false;

    // Learn "this host can't run that agent" from a spawn failure so the next
    // pending-delivery tick doesn't hand it the same kind of work again.
    const missingAgent = isError ? spawnFailureAgent(errorMessage) : null;
    if (missingAgent && conn.hostId) {
      const set = this.hostMissingAgents.get(conn.hostId) ?? new Set<string>();
      if (!set.has(missingAgent)) {
        console.warn(
          `[Relay] host ${conn.hostId} cannot spawn "${missingAgent}" — no longer offering it that agent`,
        );
      }
      set.add(missingAgent);
      this.hostMissingAgents.set(conn.hostId, set);
    }

    const stateResult = await this.deriveAndWriteState(
      msg.sessionId,
      msg.status,
      isError && errorMessage
        ? {
            lastError: {
              code: summary?.code ?? "AGENT_ERROR",
              message: errorMessage,
              timestamp: new Date().toISOString(),
            },
          }
        : undefined,
    );
    // Tell a genuinely REJECTED transition (terminal-is-final / onlyIfPrevIn)
    // apart from a same-state REDELIVERY (previous === incoming). A rejection
    // gets no side effects. A same-state redelivery still needs to (re-)issue
    // the idempotent push intent below: a crash between the status commit and
    // the outbox enqueue on the FIRST pass would otherwise leave the ack unsent,
    // the runner redelivers, this pass no-ops the state write, and the owed
    // blocked/terminal notification would be permanently lost (no backstop row).
    const alreadyAtTarget = !stateResult.applied && stateResult.previous === msg.status;
    if (!stateResult.applied && !alreadyAtTarget) {
      return;
    }
    const freshlyApplied = stateResult.applied;

    // Sync task_run and work_item status on terminal states. "error" is
    // terminal too (the runner emits it on an agent crash) — without it here,
    // a crashed run stayed stuck showing "running" in the UI forever.
    if (
      msg.status === "completed" ||
      msg.status === "failed" ||
      msg.status === "error" ||
      msg.status === "interrupted"
    ) {
      // task_runs / work_items don't have an "error" status in their enum —
      // map it to "failed" so the downstream writes satisfy the constraint.
      const runStatus = msg.status === "error" ? "failed" : msg.status;

      // These status writes are all idempotent (SET status = terminal), so they
      // run on BOTH fresh apply and same-state redelivery — a crash between the
      // status commit and these writes would otherwise leave task_run/agent_run
      // stuck "running" while the conversation is terminal, never repaired.
      const taskRun = await db.query.taskRuns.findFirst({
        where: eq(taskRuns.sessionId, msg.sessionId),
        columns: { id: true, workItemId: true },
      });
      if (taskRun) {
        // Record the PR (opened on the git host by the runner) in bob's own
        // tracking so it's visible in the UI. recordPullRequest is idempotent
        // on the PR url.
        let pullRequestId: string | undefined;
        if (msg.status === "completed" && summary?.pullRequestUrl) {
          pullRequestId = await this.recordPullRequest(
            session,
            summary.pullRequestUrl,
            summary.branch,
            summary.baseBranch,
          ).catch((err) => {
            console.error("[Relay] Failed to record PR:", err);
            return undefined;
          });
        }

        await db
          .update(taskRuns)
          .set({
            status: runStatus,
            ...(isError && errorMessage ? { blockedReason: errorMessage } : {}),
            ...(pullRequestId ? { pullRequestId } : {}),
            completedAt: sql`now()`,
          })
          .where(eq(taskRuns.id, taskRun.id));

        if (taskRun.workItemId) {
          await db
            .update(workItems)
            .set({ status: msg.status === "completed" ? "in_review" : branchAdmissionBlocked ? "blocked" : "ready" })
            .where(eq(workItems.id, taskRun.workItemId));
        }
      }

      // Public dispatches can link a work item without creating a task_run.
      // A deterministic admission failure must stop their provider loop too.
      if (branchAdmissionBlocked && !taskRun?.workItemId && session.workItemId) {
        await db.update(workItems).set({ status: "blocked" }).where(eq(workItems.id, session.workItemId));
      }

      // Bridge: update agent_runs for dashboard (idempotent)
      await db
        .update(agentRuns)
        .set({
          status: runStatus,
          completedAt: sql`now()`,
          summary: summary ?? { status: msg.status },
        })
        .where(eq(agentRuns.sessionId, msg.sessionId));

      // Bridge: write activity for work-item-linked sessions. This INSERT is the
      // only non-idempotent write here, so it is the one thing gated on a fresh
      // apply — a redelivery must not append a duplicate activity row.
      if (freshlyApplied && session.workItemId) {
        await db.insert(activities).values({
          workItemId: session.workItemId,
          userId: session.userId,
          type: "status_changed",
          fromValue: "running",
          toValue: msg.status,
          metadata: {
            sessionId: msg.sessionId,
            agentType: session.agentType,
            ...(errorMessage ? { error: errorMessage } : {}),
          },
        });
      }

      // Push (via the outbox): record the send intent. Idempotent — the outbox
      // occurrence key (sessionId, transition, sourceSendSeq) dedups a redeliver
      // — so this ALWAYS runs (fresh apply OR same-state redelivery), closing
      // the crash-between-commit-and-enqueue window. When the session was
      // host_unknown, the terminal push doubles as the retraction of the
      // "lost contact" alarm.
      await this.enqueueTerminalNotification(
        session,
        runStatus as SessionStatus,
        errorMessage,
        summary,
        stateResult.corrective,
        msg.sendSeq ?? -1,
      );
    } else if (msg.status === "blocked") {
      // The wedge's marquee push: the run is paused on a human decision.
      const toolName =
        typeof msg.summary?.toolName === "string" ? msg.summary.toolName : undefined;
      const isReauth = msg.summary?.reason === "re-auth";
      await enqueueTransition({
        sessionId: msg.sessionId,
        userId: session.userId,
        transition: "blocked",
        sourceSendSeq: msg.sendSeq ?? -1,
        title: `${session.workItemIdentifierSnapshot ?? session.title ?? "Your agent task"} needs you`,
        body: isReauth
          ? "The agent hit an authentication problem and needs re-auth."
          : toolName
            ? `Approval requested: ${toolName}`
            : "The agent is waiting for your approval.",
        data: {
          type: "session.blocked",
          sessionId: msg.sessionId,
          workItemId: session.workItemId ?? undefined,
          transition: "blocked",
          sourceSendSeq: msg.sendSeq ?? -1,
          requestId: msg.summary?.requestId,
        },
        priority: "high",
      });
    }

    // A same-state redelivery only needed to (re)issue the idempotent push
    // intent above; the ephemeral subscriber fan-out already fired on the fresh
    // apply, so stop here (also avoids redundant broadcast queries).
    if (!freshlyApplied) return;

    const planningCounts = session.sessionType === "planning"
      ? (await this.getPlanningDraftCounts([session.id])).get(session.id) ?? {
          draftCount: 0,
          producedTaskCount: 0,
        }
      : {
          draftCount: undefined,
          producedTaskCount: undefined,
        };

    const subs = this.subscribers.get(msg.sessionId);
    if (subs) {
      for (const sub of subs) {
        this.send(sub, {
          type: "session_status_changed",
          sessionId: msg.sessionId,
          status: msg.status,
          title: session.title ?? undefined,
          agentType: session.agentType,
          sessionType: session.sessionType,
          workItemId: session.workItemId ?? undefined,
          workItemIdentifier: session.workItemIdentifierSnapshot ?? undefined,
          draftCount: planningCounts.draftCount,
          producedTaskCount: planningCounts.producedTaskCount,
        });
      }
    }

    await this.broadcastWorkspaceSessionStatusChanged(
      conn.userId!,
      session,
      msg.status,
      planningCounts,
    );
  }

  /**
   * Record a PR (already opened on the git host by the runner) in bob's
   * pull_requests table and return its id, so gateway-dispatched work shows up
   * in the UI. Idempotent on the PR url. Best-effort: returns undefined if the
   * url can't be parsed or the row can't be written.
   */
  private async recordPullRequest(
    session: {
      id: string;
      userId: string;
      title?: string | null;
      repositoryId?: string | null;
      workItemIdentifierSnapshot?: string | null;
    },
    url: string,
    branch?: string,
    baseBranch?: string,
  ): Promise<string | undefined> {
    const parsed = parsePrUrl(url);
    if (!parsed) return undefined;
    const { host, owner, repo, number, provider } = parsed;

    const existing = await db.query.pullRequests.findFirst({
      where: eq(pullRequests.url, url),
      columns: { id: true },
    });
    if (existing) return existing.id;

    const [row] = await db
      .insert(pullRequests)
      .values({
        userId: session.userId,
        repositoryId: session.repositoryId ?? null,
        provider,
        instanceUrl: provider === "github" ? null : `https://${host}`,
        remoteOwner: owner,
        remoteName: repo,
        number,
        headBranch: branch ?? `pr-${number}`,
        baseBranch: baseBranch ?? "main",
        title: session.title ?? `PR #${number}`,
        status: "open",
        url,
        sessionId: session.id,
        planningTaskId: session.workItemIdentifierSnapshot ?? null,
      })
      .returning({ id: pullRequests.id });
    return row?.id;
  }

  /**
   * Record the "run finished" send intent in the outbox (the worker delivers
   * with retries). Completed → success (PR link if any); error/failed → the
   * failure reason; interrupted → a stopped note. Planning sessions are
   * skipped (they're short and interactive).
   */
  private async enqueueTerminalNotification(
    session: {
      id: string;
      userId: string;
      title?: string | null;
      sessionType?: string | null;
      workItemId?: string | null;
      workItemIdentifierSnapshot?: string | null;
    },
    status: SessionStatus,
    errorMessage: string | undefined,
    summary: { pullRequestUrl?: string } | undefined,
    corrective: boolean,
    sourceSendSeq: number,
  ): Promise<void> {
    if (session.sessionType === "planning") return;

    const label =
      session.workItemIdentifierSnapshot ?? session.title ?? "Your agent task";

    // Tap target: the mobile handler routes on workItemId (→ work item) and
    // falls back to `url`. Include both so a tap always lands somewhere useful.
    const routing = {
      workItemId: session.workItemId ?? undefined,
      sessionId: session.id,
      url: session.workItemId ? undefined : `/chat?session=${session.id}`,
    };

    // Corrective copy: contact was lost (host_unknown pushed earlier) but the
    // run actually finished — say so explicitly, retracting the alarm.
    const correctivePrefix = corrective ? "Contact restored — " : "";

    let notification: Parameters<typeof pushToUser>[1] | null = null;
    if (status === "completed") {
      notification = {
        title: `${label} completed`,
        body:
          correctivePrefix +
          (summary?.pullRequestUrl
            ? "Pull request is ready for review."
            : "The agent finished the task."),
        data: {
          type: "task.completed",
          pullRequestUrl: summary?.pullRequestUrl,
          ...routing,
        },
        channelId: "tasks",
        priority: "high",
      };
    } else if (status === "error" || status === "failed") {
      notification = {
        // Generic body: errorMessage is agent/tool-derived free text that can
        // contain secrets, tokens, paths, or stack traces, and a push body is
        // shown on the lock screen and passes through APNs/FCM. The detail is
        // kept in-app (chatConversations.lastError); the push just says to open.
        title: `${label} failed`,
        body: "The agent run failed — open to see details.",
        data: { type: "session.error", ...routing },
        channelId: "tasks",
        priority: "high",
      };
    } else if (status === "interrupted") {
      notification = {
        title: `${label} stopped`,
        body: "The agent run was interrupted.",
        data: { type: "session.interrupted", ...routing },
        channelId: "tasks",
        priority: "default",
      };
    }

    if (!notification) return;
    await enqueueTransition({
      sessionId: session.id,
      userId: session.userId,
      transition: status === "error" ? "failed" : status,
      sourceSendSeq,
      title: notification.title,
      body: notification.body,
      data: {
        ...(notification.data ?? {}),
        transition: status === "error" ? "failed" : status,
        sourceSendSeq,
      },
      channelId: notification.channelId,
      priority: notification.priority,
    });
  }

  private async broadcastWorkspaceSessionStatusChanged(
    userId: string,
    session: any,
    status: SessionStatus,
    planningCounts: { draftCount?: number; producedTaskCount?: number },
  ): Promise<void> {
    const userConns = this.clientsByUser.get(userId);
    if (!userConns) return;

    for (const c of userConns) {
      if (!c.workspaceSubscribed) continue;
      const scopeId = c.workspaceScopeId;
      const subscriptionVersion = c.workspaceSubscriptionVersion;
      if (c.workspaceStatusFilter?.length && !c.workspaceStatusFilter.includes(status)) continue;
      if (scopeId) {
        if (!(await this.workspaceAccess(c.userId!, scopeId)).member) {
          if (c.workspaceSubscriptionVersion === subscriptionVersion) c.workspaceSubscribed = false;
          continue;
        }
        const [matchingSession] = await this.filterSessionsByWorkspace([session], scopeId);
        if (!matchingSession) continue;
      }
      if (!c.workspaceSubscribed || c.workspaceSubscriptionVersion !== subscriptionVersion) continue;
      this.send(c, {
        type: "session_status_changed",
        sessionId: session.id,
        status,
        title: session.title ?? undefined,
        agentType: session.agentType,
        sessionType: session.sessionType,
        workItemId: session.workItemId ?? undefined,
        workItemIdentifier: session.workItemIdentifierSnapshot ?? undefined,
        draftCount: planningCounts.draftCount,
        producedTaskCount: planningCounts.producedTaskCount,
      });
    }
  }

  /**
   * Fan an invalidation to EVERY workspace-subscribed browser regardless of
   * scope — for events that belong to no Bob workspace (ForgeGraph CI /
   * deploy / alert changes bridged from its SSE feed). Consumers treat it as
   * "refetch pipeline state"; the payload identifies the source event.
   */
  broadcastGlobalInvalidation(
    type: ServerWorkspaceInvalidationType,
    payload?: Record<string, unknown>,
  ): number {
    let sent = 0;
    for (const c of this.connections.values()) {
      if (c.kind !== "browser" || !c.workspaceSubscribed) continue;
      this.send(c, { type, createdAt: new Date().toISOString(), payload });
      sent++;
    }
    return sent;
  }

  private async broadcastWorkspaceIdInvalidation(
    workspaceId: string,
    type: ServerWorkspaceInvalidationType,
    entityId?: string,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    for (const c of this.connections.values()) {
      if (c.kind !== "browser") continue;
      if (!c.workspaceSubscribed) continue;
      const scopeId = c.workspaceScopeId;
      const subscriptionVersion = c.workspaceSubscriptionVersion;
      if (c.workspaceScopeId && c.workspaceScopeId !== workspaceId) continue;
      if (!(await this.workspaceAccess(c.userId!, workspaceId)).member) continue;
      if (!c.workspaceSubscribed || (c.workspaceScopeId && c.workspaceScopeId !== workspaceId)) continue;
      if (!c.workspaceSubscribed || c.workspaceSubscriptionVersion !== subscriptionVersion) continue;
      this.send(c, {
        type,
        workspaceId,
        entityId,
        createdAt: new Date().toISOString(),
        payload,
      });
    }
  }

  private async broadcastWorkspaceInvalidation(
    userId: string,
    session: any,
    type: ServerWorkspaceInvalidationType,
  ): Promise<void> {
    const userConns = this.clientsByUser.get(userId);
    if (!userConns) return;

    for (const c of userConns) {
      if (!c.workspaceSubscribed) continue;
      const scopeId = c.workspaceScopeId;
      const subscriptionVersion = c.workspaceSubscriptionVersion;
      if (
        c.workspaceStatusFilter?.length &&
        !c.workspaceStatusFilter.includes(session.status as SessionStatus)
      ) {
        continue;
      }
      if (scopeId) {
        if (!(await this.workspaceAccess(c.userId!, scopeId)).member) {
          if (c.workspaceSubscriptionVersion === subscriptionVersion) c.workspaceSubscribed = false;
          continue;
        }
        const [matchingSession] = await this.filterSessionsByWorkspace([session], scopeId);
        if (!matchingSession) continue;
      }
      if (!c.workspaceSubscribed || c.workspaceSubscriptionVersion !== subscriptionVersion) continue;
      this.send(c, {
        type,
        workspaceId: scopeId,
        entityId: session.id,
        createdAt: new Date().toISOString(),
      });
    }
  }

  // ── Workspace subscription ────────────────────────────────────────

  private async workspaceAccess(userId: string, workspaceId: string): Promise<{ member: boolean; hostAuth: boolean }> {
    const workspace = await db.query.workspaces.findFirst({
      where: eq(workspaces.id, workspaceId),
      columns: { id: true, ownerUserId: true },
    });
    if (!workspace) return { member: false, hostAuth: false };
    if (workspace.ownerUserId === userId) return { member: true, hostAuth: true };
    const membership = await db.query.workspaceMembers.findFirst({
      where: and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      columns: { id: true },
    });
    return { member: Boolean(membership), hostAuth: false };
  }

  private async handleSubscribeWorkspace(conn: Connection, msg: ClientSubscribeWorkspace): Promise<void> {
    const subscriptionVersion = ++conn.workspaceSubscriptionVersion;
    if (msg.workspaceId && !(await this.workspaceAccess(conn.userId!, msg.workspaceId)).member) {
      this.send(conn, createError("FORBIDDEN", "Workspace access denied"));
      return;
    }
    if (conn.workspaceSubscriptionVersion !== subscriptionVersion) return;
    conn.workspaceSubscribed = true;
    conn.workspaceScopeId = msg.workspaceId;
    conn.workspaceStatusFilter = msg.statusFilter;

    let rows = await db.query.chatConversations.findMany({
      where: eq(chatConversations.userId, conn.userId!),
      orderBy: [desc(chatConversations.lastActivityAt)],
      limit: 200,
    });
    rows = await this.filterSessionsByWorkspace(rows, msg.workspaceId);
    const planningSessionIds = rows
      .filter((row) => row.sessionType === "planning")
      .map((row) => row.id);
    const countsBySession = await this.getPlanningDraftCounts(planningSessionIds);

    let sessions = rows.map((row) => ({
      sessionId: row.id,
      status: row.status as SessionStatus,
      agentType: row.agentType,
      sessionType: row.sessionType,
      title: row.title ?? undefined,
      lastActivityAt: row.lastActivityAt ?? new Date().toISOString(),
      workItemId: row.workItemId ?? undefined,
      workItemIdentifier: row.workItemIdentifierSnapshot ?? undefined,
      draftCount: countsBySession.get(row.id)?.draftCount ?? 0,
      producedTaskCount: countsBySession.get(row.id)?.producedTaskCount ?? 0,
    }));

    if (msg.statusFilter?.length) {
      sessions = sessions.filter((s) => msg.statusFilter!.includes(s.status));
    }

    if (!conn.workspaceSubscribed || conn.workspaceSubscriptionVersion !== subscriptionVersion) return;
    if (msg.workspaceId && !(await this.workspaceAccess(conn.userId!, msg.workspaceId)).member) {
      if (conn.workspaceSubscriptionVersion === subscriptionVersion) conn.workspaceSubscribed = false;
      return;
    }
    if (!conn.workspaceSubscribed || conn.workspaceSubscriptionVersion !== subscriptionVersion) return;
    this.send(conn, { type: "workspace_snapshot", sessions });
    if (msg.workspaceId) {
      const daemon = this.daemonByWorkspace.get(msg.workspaceId);
      if (daemon?.hostSnapshot) {
        this.send(conn, {
          type: "host_snapshot",
          workspaceId: msg.workspaceId,
          snapshot: daemon.hostSnapshot,
        });
      }
    }
  }

  /**
   * Send to every browser subscribed to a workspace. Scoped by
   * workspaceScopeId so an auth prompt for one workspace's host never reaches
   * another's.
   */
  private async broadcastToWorkspace(workspaceId: string, msg: ServerMessage): Promise<void> {
    const requiresHostAuth = msg.type === "agent_auth_prompt" || msg.type === "agent_auth_result";
    for (const conn of this.connections.values()) {
      if (conn.kind !== "browser" || !conn.workspaceSubscribed || conn.workspaceScopeId !== workspaceId) continue;
      const subscriptionVersion = conn.workspaceSubscriptionVersion;
      const access = await this.workspaceAccess(conn.userId!, workspaceId);
      if (!access.member) {
        if (conn.workspaceSubscriptionVersion === subscriptionVersion) conn.workspaceSubscribed = false;
        continue;
      }
      if (requiresHostAuth && !access.hostAuth) continue;
      // Scope may have changed while resolving membership.
      if (conn.workspaceSubscribed && conn.workspaceSubscriptionVersion === subscriptionVersion) this.send(conn, msg);
    }
  }

  /**
   * Server → daemon: drive an interactive agent login on the host.
   *
   * Returns false when no daemon is connected for that workspace, so the caller
   * can tell the operator "host offline" rather than leaving a spinner running.
   */
  requestAgentAuth(
    workspaceId: string,
    msg: ServerAgentAuthStart | ServerAgentAuthInput | ServerAgentAuthCancel,
  ): boolean {
    const daemon = this.daemonByWorkspace.get(workspaceId);
    if (!daemon) return false;
    this.send(daemon, msg);
    return true;
  }

  /**
   * Server → daemon: start or stop the host's task runner.
   *
   * Returns false when no daemon is connected, so the caller can say "host
   * offline" instead of leaving the operator watching a spinner.
   */
  requestDispatchControl(workspaceId: string, msg: ServerDispatchControl): boolean {
    const daemon = this.daemonByWorkspace.get(workspaceId);
    if (!daemon) return false;
    this.send(daemon, msg);
    return true;
  }

  /**
   * Same contract as dispatch control: false means "no daemon", never a silent
   * drop. With `actor`, the action is written to the account's history once
   * the daemon answers (or after a minute without an answer).
   */
  requestProxyControl(workspaceId: string, msg: ServerProxyControl, audit?: { actor: string | null }): boolean {
    const daemon = this.daemonByWorkspace.get(workspaceId);
    if (!daemon) return false;
    if (audit && !this.pendingControlAudits.has(msg.requestId)) {
      const timer = setTimeout(() => this.settleControlAudit(workspaceId, msg.requestId, false, "no answer from the host daemon"), 60_000);
      timer.unref?.();
      this.pendingControlAudits.set(msg.requestId, {
        workspaceId,
        hostId: daemon.hostId ?? "unknown",
        action: msg.action,
        ...(msg.accountId ? { accountId: msg.accountId } : {}),
        actor: audit.actor,
        timer,
      });
    }
    this.send(daemon, msg);
    return true;
  }

  /** Control actions waiting for their result, so the history row records the outcome. */
  private readonly pendingControlAudits = new Map<
    string,
    { workspaceId: string; hostId: string; action: string; accountId?: string; actor: string | null; timer: ReturnType<typeof setTimeout> }
  >();

  private settleControlAudit(workspaceId: string, requestId: string, ok: boolean, detail?: string): void {
    const pending = this.pendingControlAudits.get(requestId);
    if (!pending || pending.workspaceId !== workspaceId) return;
    this.pendingControlAudits.delete(requestId);
    clearTimeout(pending.timer);
    this.recordControlEvent({ workspaceId, hostId: pending.hostId, action: pending.action, ...(pending.accountId ? { accountId: pending.accountId } : {}), actor: pending.actor, ok, ...(detail ? { detail } : {}) });
  }

  /** Write one control action to account history. Best-effort: never blocks or fails the action. */
  recordControlEvent(input: Omit<ControlAuditInput, "snapshot">): void {
    const snapshot = this.daemonByWorkspace.get(input.workspaceId)?.hostSnapshot;
    const event = controlAuditEvent({ ...input, ...(snapshot ? { snapshot } : {}) });
    void recordAccountEvents(db, [event]).catch((error) =>
      console.error("[relay] account event failed:", error instanceof Error ? error.message : error),
    );
  }

  /**
   * Proxy requests waiting for their daemon's answer, by requestId. Their
   * answers are private: they go back to the one caller and are never
   * broadcast (a sign-in URL, proxy log lines).
   */
  private readonly pendingProxyAnswers = new Map<
    string,
    {
      workspaceId: string;
      type: PrivateProxyAnswer["type"];
      resolve: (result: PrivateProxyAnswer | "timeout") => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private awaitProxyAnswer<R extends PrivateProxyAnswer>(
    workspaceId: string,
    msg: ServerProxySignIn | ServerProxyLogs | ServerProxyManage,
    type: R["type"],
    timeoutMs: number,
  ): Promise<R | "offline" | "timeout"> {
    const daemon = this.daemonByWorkspace.get(workspaceId);
    if (!daemon) return Promise.resolve("offline");
    if (this.pendingProxyAnswers.has(msg.requestId)) {
      return Promise.resolve({ type, requestId: msg.requestId, ok: false, detail: "duplicate request id" } as R);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingProxyAnswers.delete(msg.requestId);
        resolve("timeout");
      }, timeoutMs);
      timer.unref?.();
      this.pendingProxyAnswers.set(msg.requestId, {
        workspaceId,
        type,
        resolve: resolve as (result: PrivateProxyAnswer | "timeout") => void,
        timer,
      });
      this.send(daemon, msg);
    });
  }

  /**
   * Ask the workspace's daemon to take one sign-in step and wait for its
   * answer. The answer goes back to this caller only and is never broadcast:
   * `start` carries the provider's sign-in URL, which is for the person who
   * asked. "offline" means no daemon is connected; "timeout" means it did not
   * answer in time.
   */
  requestProxySignIn(
    workspaceId: string,
    msg: ServerProxySignIn,
    timeoutMs = 25_000,
  ): Promise<ClientProxySignInResult | "offline" | "timeout"> {
    return this.awaitProxyAnswer<ClientProxySignInResult>(workspaceId, msg, "proxy_sign_in_result", timeoutMs);
  }

  /** Recent proxy log lines, redacted by the daemon; for this caller only. */
  requestProxyLogs(
    workspaceId: string,
    msg: ServerProxyLogs,
    timeoutMs = 25_000,
  ): Promise<ClientProxyLogsResult | "offline" | "timeout"> {
    return this.awaitProxyAnswer<ClientProxyLogsResult>(workspaceId, msg, "proxy_logs_result", timeoutMs);
  }

  /**
   * Owner-only proxy management (routing fields, pools, routing, bindings,
   * history, reset credits), answered to this caller only. The message holds an
   * action name and checked parameters; the daemon owns every URL and path.
   */
  async requestProxyManage(
    workspaceId: string,
    msg: ServerProxyManage,
    audit?: { actor: string | null },
    timeoutMs = 25_000,
  ): Promise<ClientProxyManageResult | "offline" | "timeout"> {
    const hostId = this.daemonByWorkspace.get(workspaceId)?.hostId ?? "unknown";
    const answer = await this.awaitProxyAnswer<ClientProxyManageResult>(workspaceId, msg, "proxy_manage_result", timeoutMs);
    // Every change goes into account history with who made it; reads do not.
    if (audit && answer !== "offline" && PROXY_MANAGE_MUTATIONS.has(msg.action)) {
      this.recordControlEvent({
        workspaceId,
        hostId,
        action: msg.action,
        ...(msg.accountId ? { accountId: msg.accountId } : {}),
        actor: audit.actor,
        ...(msg.params ? { params: msg.params } : {}),
        ok: answer !== "timeout" && answer.ok === true,
        ...(answer === "timeout" ? { detail: "no answer from the host daemon" } : answer.detail ? { detail: answer.detail } : {}),
        ...(answer !== "timeout" && answer.data ? { data: answer.data } : {}),
      });
    }
    return answer;
  }

  /** A daemon's private answer, delivered only to the request it belongs to. */
  private settleProxyAnswer(workspaceId: string, result: PrivateProxyAnswer): void {
    const pending = this.pendingProxyAnswers.get(result.requestId);
    // A daemon may only answer for its own workspace's requests, with the kind of answer asked for.
    if (!pending || pending.workspaceId !== workspaceId || pending.type !== result.type) return;
    this.pendingProxyAnswers.delete(result.requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  private async broadcastHostSnapshot(workspaceId: string, snapshot: HostSnapshotWire): Promise<void> {
    await this.broadcastToWorkspace(workspaceId, { type: "host_snapshot", workspaceId, snapshot });
  }

  private async getPlanningDraftCounts(
    planningSessionIds: string[],
  ): Promise<Map<string, { draftCount: number; producedTaskCount: number }>> {
    const drafts = planningSessionIds.length > 0
      ? await db.query.planDrafts.findMany({
          where: inArray(planDrafts.sessionId, planningSessionIds),
          columns: { id: true, sessionId: true, status: true },
        })
      : [];
    const countsBySession = new Map<string, { draftCount: number; producedTaskCount: number }>();

    for (const draft of drafts as Array<{ sessionId: string; status: string }>) {
      const counts = countsBySession.get(draft.sessionId) ?? {
        draftCount: 0,
        producedTaskCount: 0,
      };
      if (draft.status === "committed") {
        counts.producedTaskCount += 1;
      } else if (draft.status === "draft") {
        counts.draftCount += 1;
      }
      countsBySession.set(draft.sessionId, counts);
    }

    return countsBySession;
  }

  private async filterSessionsByWorkspace(rows: any[], workspaceId?: string): Promise<any[]> {
    if (!workspaceId) return rows;

    const repositoryIds = rows
      .map((row) => row.repositoryId)
      .filter((value): value is string => typeof value === "string");
    const workItemIds = rows
      .map((row) => row.workItemId)
      .filter((value): value is string => typeof value === "string");

    const repositoryRows = repositoryIds.length > 0
      ? await db.query.repositories.findMany({
          where: inArray(repositories.id, repositoryIds),
          columns: { id: true, workspaceId: true },
        })
      : [];
    const workItemRows = workItemIds.length > 0
      ? await db.query.workItems.findMany({
          where: inArray(workItems.id, workItemIds),
          columns: { id: true, workspaceId: true },
        })
      : [];

    const repositoryWorkspaces = new Map(
      repositoryRows.map((row: any) => [row.id, row.workspaceId]),
    );
    const workItemWorkspaces = new Map(
      workItemRows.map((row: any) => [row.id, row.workspaceId]),
    );

    return rows.filter((row) => {
      if (row.planningWorkspaceId === workspaceId) return true;
      if (row.repositoryId && repositoryWorkspaces.get(row.repositoryId) === workspaceId) return true;
      if (row.workItemId && workItemWorkspaces.get(row.workItemId) === workspaceId) return true;
      return false;
    });
  }

  // ── Cleanup ────────────────────────────────────────────────────────

  private cleanupConnection(conn: Connection): void {
    if (conn.heartbeatTimer) {
      clearInterval(conn.heartbeatTimer);
      conn.heartbeatTimer = null;
    }

    // Remove from subscribers + presence
    for (const sessionId of conn.subscribedSessions) {
      const subs = this.subscribers.get(sessionId);
      if (subs) {
        subs.delete(conn);
        if (subs.size === 0) this.subscribers.delete(sessionId);
      }
      this.leavePresence(conn, sessionId);
    }

    // Remove from user clients
    if (conn.kind === "browser" && conn.userId) {
      const userSet = this.clientsByUser.get(conn.userId);
      if (userSet) {
        userSet.delete(conn);
        if (userSet.size === 0) this.clientsByUser.delete(conn.userId);
      }
    }

    // Remove from daemon map
    if (conn.kind === "daemon" && conn.workspaceId) {
      const current = this.daemonByWorkspace.get(conn.workspaceId);
      if (current === conn) {
        this.daemonByWorkspace.delete(conn.workspaceId);
      }
    }

    this.connections.delete(conn.id);
  }

  private send(conn: Connection, msg: ServerMessage): void {
    if (conn.ws.readyState !== 1 /* OPEN */) return;
    conn.ws.send(encodeServerMessage(msg));
  }
}
