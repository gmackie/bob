import { createRequire } from "node:module";
import { withTraceSpan } from "@gmacko/core/telemetry/deep";
import type { T3Config } from "./t3-client";
import { isAutolabTask } from "./t3-bridge";
import { readDispatchTrace } from "./trace-dispatch";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { watchWorktree } from "./worktree-watch";
import { summarizeChecks, type CheckEvent } from "@forgegraph/check-events";
import { chmodSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import WebSocket from "ws";

import type {
  AgentAdapter,
  AdapterEvent,
  AdapterProcessHandle,
} from "@gmacko/ooda/agent-adapters";
import { claudeDenyArgs } from "@gmacko/ooda/agent-adapters";
import {
  emitSkillfleetWorkflowEvent,
  normalizeSkillfleetRuntime,
} from "@gmacko/core/skillfleet-bridge";
import { bobRunReporterFromEnv, type BobRunReporter } from "./bob-run-reporter";
import { AgentCredentials } from "./agent-credentials.js";
import { DispatchControl } from "./dispatch-control.js";
import { hasToolList, toolListEnvironment } from "./persona-tools";
import { resolveProxyRoute } from "@bob/execution/providers";
import {
  extractPlanningDrafts,
  PLANNING_DRAFT_INSTRUCTION,
} from "@bob/execution/planning/extractPlanDrafts";
import type { ProxyControlAction, ServerProxyLogs, ServerProxyManage, ServerProxySignIn } from "@bob/ws";
import { ProxyControl } from "./proxy-control";
import { UsagePoller } from "./budget/usage-poller";
import { bobClientKeysFromEnv } from "./budget/client-keys";
import { QuotaSync } from "./budget/quota-sync";
import { NativeSessionTracker } from "./budget/native-session";
import { assertValidWorktreeBranch, INVALID_BRANCH_ERROR, releaseBranchFromStaleWorktrees, worktreeDirectoryName } from "./worktree-prepare.js";
import {
  commitTrailer,
  commitTrailerInstruction,
  pullRequestBody,
  pullRequestTitle,
  rangeReferencesIssue,
  trackerIdentifierForSession,
} from "./tracker-naming.js";
import { EventBuffer } from "./event-buffer";
import {
  adoptSupervisedRun,
  journalLength,
  spawnSupervised,
  writeConsumedOffset,
  type RunMeta,
} from "./supervisor";
import {
  oodaCorrelationFrom,
  type OodaCorrelation,
  type BobRunOutcome,
} from "./ooda-callback.js";

/** The dispatching system recorded by Bob's public dispatch (metadata.source). */
export function dispatchSourceSystem(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const source = metadata?.source;
  if (!source || typeof source !== "object") return undefined;
  const system = (source as Record<string, unknown>).system;
  return typeof system === "string" ? system : undefined;
}

/**
 * Whether a run counts as a failure when its branch ends with no change.
 * Scoped to GenTrellis research: a hypothesis run exists to produce a code
 * change for the lab to evaluate, whereas tracker work items and repair/review
 * sessions can legitimately finish without touching their session branch.
 */
export function requiresCodeChange(
  session: Pick<ServerSessionAvailable, "personaConfig" | "description">,
): boolean {
  return isAutolabTask({
    sourceSystem: dispatchSourceSystem(session.personaConfig?.metadata),
    prompt: session.description ?? "",
  });
}

export const NO_COMMITS_ERROR = "agent finished without committing any changes";

const RECONNECT_DELAY_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const HELLO_TIMEOUT_MS = 15_000;

/**
 * A runner state directory: the env override, else `~/.bob-runner/<name>`.
 * Under vitest the override is required, so a test can never read or write the
 * live runner's journal and get its fixture frames replayed to the gateway
 * (BOB-64). `src/__tests__/setup.ts` sets both overrides per test file.
 */
export function runnerStateDir(
  envVar: "BOB_RUNNER_BUFFER_DIR" | "BOB_RUNNER_SUPERVISE_DIR",
  name: string,
): string {
  const override = process.env[envVar];
  if (override) return override;
  if (process.env.VITEST) {
    throw new Error(`${envVar} is unset under vitest; refusing to use ~/.bob-runner/${name}`);
  }
  return join(homedir(), ".bob-runner", name);
}

/**
 * Extract a short, human-readable tail from an agent's captured output for use
 * in an error message. Prefers the last non-empty lines; if the output is
 * stream-json (claude/codex), pulls the message text out of the last few JSON
 * objects rather than dumping raw JSON. Capped so a bad run can't bloat the
 * surfaced error.
 */
export function outputTail(output: string, maxChars = 500): string {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const readable: string[] = [];
  for (const line of lines.slice(-12)) {
    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const obj = JSON.parse(line) as {
          message?: unknown;
          error?: unknown;
          result?: unknown;
        };
        const text = obj.error ?? obj.message ?? obj.result;
        if (typeof text === "string" && text.trim()) readable.push(text.trim());
        continue;
      } catch {
        // fall through to raw line
      }
    }
    readable.push(line);
  }
  const tail = readable.slice(-6).join(" | ").trim();
  return tail.length > maxChars ? `…${tail.slice(-maxChars)}` : tail;
}

export interface BobGatewayConfig {
  gatewayUrl: string;
  apiKey: string;
  workspaceId: string;
  devDir: string;
  maxConcurrent: number;
  t3?: T3Config;
  /**
   * Phase 5 M2 read-back. Called when an OODA-dispatched run finishes so the
   * runner (which owns the thread workspaces on disk) can write the outcome
   * back via promoteNote. Undefined = read-back off (the default). Only invoked
   * for sessions that carry an ooda correlation, so it's dark until M1 dispatch
   * is enabled.
   */
  onBobOutcome?: (
    correlation: OodaCorrelation,
    outcome: BobRunOutcome,
  ) => void | Promise<void>;
}

interface WorktreeContext {
  path: string;
  repoPath: string;
  branch: string;
  baseBranch: string;
}

interface ServerSessionAvailable {
  type: "session_available";
  sessionId: string;
  /** Gateway-resolved ownership; never inferred from a display identifier. */
  workspaceId?: string;
  workItemId?: string;
  issueId?: string;
  forgeGraphWorkItemId?: string;
  workingDirectory: string;
  agentType: string;
  title?: string;
  sessionType?: "execution" | "planning";
  description?: string;
  identifier?: string;
  /**
   * Feature branch set by the server only when the work item's project has a
   * mapped repo. Its presence is the signal to run in an isolated worktree
   * (off `workingDirectory`, which then carries the repo path) and open a PR.
   */
  branch?: string;
  personaId?: string;
  personaConfig?: {
    model?: string;
    systemPrompt?: string;
    allowedTools?: string[];
    autonomyLevel?: string;
    metadata?: Record<string, unknown>;
  };
  planningContext?: {
    workspaceId?: string;
    projectId?: string;
    projectName?: string;
    launchContext?: {
      intent: "shape" | "breakdown";
      notes: string;
      workItem?: { id: string; identifier: string; title: string; kind: string };
      selectedRepoSources: Array<{ id: string; label: string; path: string; detail: string }>;
      attachedFiles: Array<{ name: string; sizeLabel: string; content?: string }>;
    };
  };
}

/**
 * Can this runner actually execute `agentType`?
 *
 * A runner used to claim ANY session offered to it and only discover a missing
 * agent when the spawn failed — 74 sessions died with `spawn codex ENOENT` on
 * 2026-08-22 because two personal machines (gmacko-mini, vanuc) claimed codex
 * work they had no binary for, burning the dispatch each time. Declining is
 * safe: an unclaimed session stays `pending` and the gateway re-offers it to
 * the other daemons on their next delivery tick.
 *
 * Pure so the PATH resolution is testable: `pathDirs` is the search path and
 * `isExecutable` the filesystem probe.
 */
export function canRunAgentBinary(
  command: string,
  pathDirs: readonly string[],
  isExecutable: (p: string) => boolean,
): boolean {
  if (command.includes("/")) return isExecutable(command);
  return pathDirs.some((dir) => dir.length > 0 && isExecutable(`${dir}/${command}`));
}

export function buildCliCommand(
  agentType: string,
  prompt: string,
  session: Pick<ServerSessionAvailable, "personaConfig">,
): { command: string; args: string[] } {
  const persona = session.personaConfig;
  if (hasToolList(persona) && agentType !== "claude") {
    throw new Error(`${agentType} cannot enforce this persona's tool list. Use Claude or remove the list.`);
  }
  switch (agentType) {
    case "claude": {
      const args = [
        "--output-format",
        "stream-json",
        "--verbose",
        ...(persona?.allowedTools?.length
          ? claudeDenyArgs(persona.allowedTools)
          : ["--dangerously-skip-permissions"]),
      ];
      if (persona?.model) args.push("--model", persona.model);
      if (persona?.allowedTools?.length) args.push("--allowedTools", persona.allowedTools.join(","));
      if (persona?.systemPrompt) args.push("--append-system-prompt", persona.systemPrompt);
      // `--allowedTools` takes several values and would swallow a bare prompt.
      args.push("--", prompt);
      return { command: "claude", args };
    }
    case "codex": {
      const codexPrompt = persona?.systemPrompt
        ? `${persona.systemPrompt}\n\n---\n\n${prompt}`
        : prompt;
      const args = [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
      ];
      if (persona?.model) args.push("-m", persona.model);
      args.push(codexPrompt);
      return { command: "codex", args };
    }
    case "cursor": {
      const args = ["--print", "--yolo", "--trust"];
      if (persona?.model) args.push("--model", persona.model);
      const cursorPrompt = persona?.systemPrompt
        ? `${persona.systemPrompt}\n\n---\n\n${prompt}`
        : prompt;
      args.push(cursorPrompt);
      return { command: "cursor-agent", args };
    }
    default: {
      const args = ["--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"];
      if (persona?.model) args.push("--model", persona.model);
      if (persona?.systemPrompt) args.push("--append-system-prompt", persona.systemPrompt);
      args.push(prompt);
      return { command: "claude", args };
    }
  }
}

type ServerMessage =
  | { type: "hello_ok"; userId: string; heartbeatIntervalMs: number }
  | { type: "error"; code: string; message: string }
  | { type: "pong" }
  | { type: "session_stop"; sessionId: string }
  | { type: "event_ack"; sessionId: string; sendSeq: number }
  | {
      type: "event";
      sessionId: string;
      eventType: string;
      direction: string;
      payload: Record<string, unknown>;
    }
  | ServerSessionAvailable
  | { type: "agent_auth_start"; requestId: string; provider: string }
  | { type: "agent_auth_input"; requestId: string; value: string }
  | { type: "agent_auth_cancel"; requestId: string }
  | { type: "dispatch_control"; requestId: string; action: "start" | "stop" }
  | { type: "proxy_control"; requestId: string; action: "refresh" | "enable" | "disable" | "test"; accountId?: string }
  | { type: string };

export class BobGatewayConnector {
  /**
   * Agent credential state and browser-driven re-auth. Lives on this class
   * because this connector owns the workspace's single daemon slot. Assigned in
   * the constructor: field initializers run in declaration order, and hostId is
   * declared below this point.
   */
  private readonly credentials: AgentCredentials;
  private readonly dispatch: DispatchControl;
  private readonly proxyControl: ProxyControl | undefined;
  /** Token ledger from the proxy usage queue (BOB-76); absent without a route and management key. */
  private readonly usagePoller: UsagePoller | undefined;
  /** Quota history from the proxy host's poller, as meter samples; absent without a route and management key. */
  private readonly quotaSync: QuotaSync | undefined;
  /** Finds each run's agent CLI session id so its proxy usage joins to the run (BOB-76). */
  private readonly nativeSessions = new NativeSessionTracker((runSessionId, nativeSessionId) =>
    this.usagePoller?.linkSession(nativeSessionId, runSessionId),
  );
  /**
   * Last few KB of each run's output, kept only until the run ends. Needed
   * because a provider's billing error (the 402 that went undetected for
   * eight days) shows up in run output and nowhere else.
   */
  private readonly runOutputTail = new Map<string, string>();


  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private helloTimer: NodeJS.Timeout | null = null;
  private authenticated = false;
  private reconnectAttempt = 0;
  // Presence map for capacity counting; values are never read. Adapter runs
  // store a sentinel, CLI runs store the child process.
  private activeSessions = new Map<string, ChildProcess | { supervised: true }>();
  // Live control handles (kill/steer) for every in-flight run, adapter or CLI.
  private sessionHandles = new Map<string, AdapterProcessHandle>();
  // Sessions the user asked to stop — their exit is reported as interrupted, not error.
  private stopRequested = new Set<string>();
  private adapters: Map<string, AgentAdapter>;
  private stopped = false;
  // Reports gateway-dispatched runs to Bob's public API as agentRuns so they
  // appear in Recent Outcomes (the same surface the task-runner reports to).
  private bobReporter: BobRunReporter = bobRunReporterFromEnv();
  // Durable half of the envelope protocol: every mutation frame is journaled
  // with a per-session send-seq before it is sent, replayed on reconnect, and
  // truncated when the gateway acks it (event_ack).
  private buffer: EventBuffer;
  // Sessions running under a detached supervisor wrapper: graceful runner
  // shutdown must NOT kill these (the wrapper owns them; the next runner
  // generation adopts them).
  private supervisedSessions = new Set<string>();
  // Lease identity: hostId names the box; connectorInstanceId changes every
  // runner start so the gateway can tell a restart from a reconnect.
  private readonly hostId = process.env.BOB_RUNNER_HOST_ID ?? hostname();
  private readonly connectorInstanceId = `runner-${process.pid}-${randomUUID().slice(0, 8)}`;

  constructor(
    private config: BobGatewayConfig,
    adapters: Map<string, AgentAdapter>,
  ) {
    this.adapters = adapters;
    this.buffer = new EventBuffer(
      runnerStateDir("BOB_RUNNER_BUFFER_DIR", "event-buffer"),
    );
    this.dispatch = new DispatchControl({ send: (msg) => this.send(msg as never) });
    this.credentials = new AgentCredentials({
      hostId: this.hostId,
      daemonVersion: process.env.BOB_RUNNER_VERSION ?? "dev",
      send: (msg) => this.send(msg as never),
      queueDepth: () => this.activeSessions.size,
      dispatchRunning: () => this.dispatch.isRunning(),
    });
    // The proxy's management key lives on this host and nowhere else, so this
    // is the only place that can act on a proxy account. Absent a route the
    // control plane answers every request with "not routed through a proxy".
    const proxyRoute = resolveProxyRoute(process.env);
    this.proxyControl = proxyRoute
      ? new ProxyControl({
          route: proxyRoute,
          managementKey: process.env.CLIPROXY_MANAGEMENT_KEY?.trim() || undefined,
          send: (msg) => this.send(msg as never),
          accounts: () => this.credentials.proxyAccounts(),
          refreshSnapshot: () => this.credentials.refreshSnapshot(),
        })
      : undefined;
    const managementKey = process.env.CLIPROXY_MANAGEMENT_KEY?.trim() || undefined;
    // With BOB_BUDGET_USAGE_SOURCE=remote the proxy host's collector drains the
    // usage queue (a pop is destructive, so only one process may), and this
    // runner only ships the run-to-agent-session links it observes.
    const remoteUsage = process.env.BOB_BUDGET_USAGE_SOURCE?.trim() === "remote";
    const spoolPath = process.env.BOB_RUNNER_BUDGET_SPOOL ?? join(homedir(), ".bob-runner", "budget", "usage-ledger.json");
    if (remoteUsage && process.env.BOB_BUDGET_RUN_WEIGHTED_TOKEN_CAP) {
      console.warn("[bob-gw] BOB_BUDGET_RUN_WEIGHTED_TOKEN_CAP is ignored with BOB_BUDGET_USAGE_SOURCE=remote: this runner no longer sees per-run usage");
    }
    this.usagePoller = remoteUsage
      ? new UsagePoller({
          baseUrl: proxyRoute?.baseUrl ?? "",
          bobApiKeys: [],
          drainQueue: false,
          spoolPath,
          send: (msg) => this.send(msg),
          isConnected: () => this.authenticated && this.ws?.readyState === WebSocket.OPEN,
          log: (line) => console.log(`[bob-gw] ${JSON.stringify(line)}`),
        })
      : proxyRoute && managementKey
        ? new UsagePoller({
            baseUrl: proxyRoute.baseUrl,
            managementKey,
            // Requests made with this host's proxy keys are Bob's; any other
            // key on the proxy is interactive use. Extra runner keys (e.g. a
            // review runner) can be listed in BOB_BUDGET_BOB_API_KEYS, and
            // server-side inference keys (CLIPROXY_INFERENCE_API_KEY,
            // BOB_BUDGET_SERVER_API_KEYS) count as `server`.
            bobApiKeys: [proxyRoute.apiKey, ...bobClientKeysFromEnv(process.env).bob],
            serverApiKeys: bobClientKeysFromEnv(process.env).server,
            spoolPath,
            send: (msg) => this.send(msg),
            isConnected: () => this.authenticated && this.ws?.readyState === WebSocket.OPEN,
            log: (line) => console.log(`[bob-gw] ${JSON.stringify(line)}`),
            // Runaway guard: a run whose weighted tokens pass the cap is
            // stopped. Off unless BOB_BUDGET_RUN_WEIGHTED_TOKEN_CAP is set.
            runWeightedTokenCap: Number(process.env.BOB_BUDGET_RUN_WEIGHTED_TOKEN_CAP) || undefined,
            onRunaway: (runSessionId, weighted) => this.stopRunawayRun(runSessionId, weighted),
          })
        : undefined;
    // Every 5 minutes, the quota readings the proxy host's poller recorded
    // (idle accounts included), as meter samples. BOB_QUOTA_SYNC=off disables it.
    this.quotaSync =
      proxyRoute && managementKey && process.env.BOB_QUOTA_SYNC?.trim() !== "off"
        ? new QuotaSync({
            baseUrl: proxyRoute.baseUrl,
            managementKey,
            statePath: process.env.BOB_RUNNER_QUOTA_SYNC_STATE ?? join(homedir(), ".bob-runner", "budget", "quota-sync.json"),
            send: (msg) => {
              if (!this.authenticated || this.ws?.readyState !== WebSocket.OPEN) return false;
              this.send(msg);
              return true;
            },
            isConnected: () => this.authenticated && this.ws?.readyState === WebSocket.OPEN,
            accounts: () => this.credentials.proxyAccounts(),
            log: (line) => console.log(`[bob-gw] ${JSON.stringify(line)}`),
          })
        : undefined;
  }

  start(): void {
    this.stopped = false;
    this.connect();
    this.usagePoller?.start();
    // After the first heartbeat, so readings map to the accounts it reported.
    if (this.quotaSync) {
      const quotaSync = this.quotaSync;
      setTimeout(() => {
        if (!this.stopped) quotaSync.start();
      }, 30_000).unref?.();
    }
    // Re-adopt runs whose detached wrappers outlived the previous runner
    // generation. Status/output frames produced here are journaled by the
    // event buffer and replay after hello_ok, so ordering vs. connection
    // doesn't matter.
    void this.adoptOrphanedRuns().catch((err) => {
      console.error("[bob-gw] Adoption sweep failed:", err instanceof Error ? err.message : err);
    });
  }

  stop(): void {
    this.stopped = true;
    this.cleanup();
    this.usagePoller?.stop();
    this.quotaSync?.stop();
    for (const [sessionId, handle] of this.sessionHandles) {
      if (this.supervisedSessions.has(sessionId)) {
        // Supervised runs survive runner shutdown by design — the detached
        // wrapper keeps the agent alive and the next runner adopts it.
        console.log(`[bob-gw] Leaving supervised session ${sessionId} running (wrapper owns it)`);
        continue;
      }
      console.log(`[bob-gw] Interrupting session ${sessionId} (graceful shutdown)`);
      this.sendStatus(sessionId, "failed", { reason: "interrupted", retryable: true });
      handle.kill();
    }
    this.sessionHandles.clear();
    this.activeSessions.clear();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    console.log(`[bob-gw] Connecting to ${this.config.gatewayUrl}`);
    this.ws = new WebSocket(this.config.gatewayUrl);

    this.ws.on("open", () => {
      this.reconnectAttempt = 0;
      this.authenticated = false;
      console.log("[bob-gw] Connected, sending hello");
      this.send({
        type: "hello",
        clientId: `executor-${process.pid}`,
        deviceType: "daemon",
        token: this.config.apiKey,
        workspaceId: this.config.workspaceId,
        hostId: this.hostId,
        connectorInstanceId: this.connectorInstanceId,
        daemonVersion: process.env.BOB_RUNNER_VERSION,
      });
      // The probe is async; hello must not wait on it, so the first snapshot
      // follows immediately as a ping. Without this the dashboard has no agent
      // health at all and the credential cards never render.
      void this.credentials
        .hostSnapshot()
        .then((hostSnapshot) =>
          this.send({ type: "ping", ts: new Date().toISOString(), hostSnapshot } as never),
        )
        .catch(() => undefined);
      // If hello_ok never arrives (e.g. the gateway hit a transient DB error
      // handling hello), the socket is open but we're unregistered and will
      // never receive sessions — force a reconnect instead of idling forever.
      this.helloTimer = setTimeout(() => {
        if (!this.authenticated) {
          console.error("[bob-gw] No hello_ok within 15s, reconnecting");
          this.ws?.terminate();
        }
      }, HELLO_TIMEOUT_MS);
      this.startHeartbeat();
    });

    this.ws.on("message", (data) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.handleMessage(msg);
    });

    this.ws.on("close", () => {
      this.cleanup();
      if (this.stopped) return;
      this.reconnectAttempt++;
      const delay = Math.min(RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempt - 1), 60_000);
      console.log(`[bob-gw] Disconnected, reconnecting in ${delay / 1000}s`);
      setTimeout(() => this.connect(), delay);
    });

    this.ws.on("error", (err) => {
      console.error("[bob-gw] WebSocket error:", err.message);
    });
  }

  private send(msg: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * Journal-then-send for every session mutation (claim, status, event).
   * The frame gets the session's next send-seq, hits disk first, and is
   * retransmitted from the journal on reconnect until the gateway acks it.
   * Never throws — a journaling failure degrades to fire-and-forget rather
   * than blocking the run.
   */
  private sendDurable(sessionId: string, frame: Record<string, unknown>): void {
    let sendSeq: number | undefined;
    try {
      sendSeq = this.buffer.assignSeq(sessionId);
      frame.sendSeq = sendSeq;
      this.buffer.append(sessionId, sendSeq, frame);
    } catch (err) {
      console.error(
        `[bob-gw] Event buffer write failed for ${sessionId} (degrading to fire-and-forget):`,
        err instanceof Error ? err.message : err,
      );
    }
    this.send(frame);
  }

  private sendStatus(
    sessionId: string,
    status: string,
    summary?: Record<string, unknown>,
  ): void {
    this.sendDurable(sessionId, {
      type: "session_status",
      sessionId,
      status,
      ...(summary ? { summary } : {}),
    });
  }

  /** Replay every unacked journaled frame (in send order) after (re)connect. */
  private replayUnacked(): void {
    for (const sessionId of this.buffer.sessionsWithUnacked()) {
      const frames = this.buffer.unacked(sessionId);
      if (frames.length === 0) continue;
      console.log(
        `[bob-gw] Replaying ${frames.length} unacked frame(s) for session ${sessionId}`,
      );
      for (const entry of frames) {
        this.send(entry.frame);
      }
    }
  }

  private handleEventAck(sessionId: string, sendSeq: number): void {
    this.buffer.ack(sessionId, sendSeq);
    // A finished session whose journal is fully acked has nothing left to
    // replay — free its files.
    if (!this.activeSessions.has(sessionId) && this.buffer.fullyAcked(sessionId)) {
      this.buffer.releaseSession(sessionId);
    }
  }

  // ── Supervised-run adoption (runner restart survival) ──────────────

  /**
   * Line scanner shared by adoption replay and post-adoption live streaming.
   * Forwards output as session events; detects control_request permission
   * prompts. During replay, permission emission is deferred: a request
   * followed by a later `result` line was already resolved before the
   * restart — re-announcing it would produce a duplicate blocked push.
   * flushPending() emits whichever requests are genuinely still open.
   */
  private makeAdoptionPump(sessionId: string) {
    let lineBuffer = "";
    const pending = new Map<string, { toolName?: string; input?: unknown }>();

    const emitPermission = (requestId: string, info: { toolName?: string; input?: unknown }) => {
      this.forwardAdapterEvent(sessionId, {
        type: "permission_request",
        data: `${info.toolName ?? "tool"} requires approval`,
        timestamp: new Date().toISOString(),
        permission: { requestId, toolName: info.toolName, input: info.input },
      });
    };

    const feed = (text: string, stream: "stdout" | "stderr", replay: boolean) => {
      this.forwardAdapterEvent(sessionId, {
        type: stream,
        data: text,
        timestamp: new Date().toISOString(),
      });
      if (stream !== "stdout") return;
      lineBuffer += text;
      let idx: number;
      while ((idx = lineBuffer.indexOf("\n")) !== -1) {
        const line = lineBuffer.slice(0, idx).trim();
        lineBuffer = lineBuffer.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        // Most output is none of these, so skip parsing it.
        if (!/"type":"(?:result|control_resolved|error|control_request)"/.test(line)) continue;
        let event: {
          type?: string;
          error?: unknown;
          refusedText?: unknown;
          request_id?: string;
          request?: { subtype?: string; tool_name?: string; input?: unknown };
        };
        try { event = JSON.parse(line); } catch { continue; /* not JSON */ }

        // Use the line's own type: an agent's input can contain any of these (BOB-252).
        switch (event.type) {
          case "result":
            // A completed turn means every earlier request was answered.
            pending.clear();
            break;
          case "control_resolved":
            if (event.request_id) pending.delete(event.request_id);
            break;
          case "error":
            // The bridge reports a refused message this way. Transcripts skip it
            // as output, which made the message look delivered (BOB-238).
            if (typeof event.error === "string") {
              this.sendEvent(sessionId, "error", "system", {
                message: event.error,
                ...(typeof event.refusedText === "string" ? { refusedText: event.refusedText } : {}),
              });
            }
            break;
          case "control_request":
            if (event.request?.subtype === "can_use_tool" && typeof event.request_id === "string") {
              const info = { toolName: event.request.tool_name, input: event.request.input };
              pending.set(event.request_id, info);
              if (!replay) emitPermission(event.request_id, info);
            }
        }
      }
    };

    const flushPending = () => {
      for (const [requestId, info] of pending) emitPermission(requestId, info);
    };

    const respond = (
      requestId: string,
      behavior: "allow" | "deny",
      message: string | undefined,
      stdinWrite: (data: string) => void,
    ): boolean => {
      if (!pending.has(requestId)) return false;
      pending.delete(requestId);
      stdinWrite(
        JSON.stringify({
          type: "control_response",
          response: {
            subtype: "success",
            request_id: requestId,
            response:
              behavior === "allow"
                ? { behavior: "allow", updatedInput: undefined }
                : { behavior: "deny", message: message ?? "Denied by user" },
          },
        }) + "\n",
      );
      return true;
    };

    return { feed, flushPending, respond };
  }

  /** Best-effort terminal handling for a run that completed under adoption. */
  private async finalizeAdoptedRun(meta: RunMeta, sessionId: string): Promise<void> {
    const session = meta.session as unknown as ServerSessionAvailable;
    let prUrl: string | null = null;
    if (meta.worktree) {
      const finalized = await this.finalizeWorktreePr(session, meta.worktree).catch((e) => {
        console.warn(
          `[bob-gw] PR finalize failed for adopted run: ${e instanceof Error ? e.message : e}`,
        );
        return { prUrl: null, unchanged: false };
      });
      prUrl = finalized.prUrl;
      if (prUrl) {
        this.sendEvent(sessionId, "pull_request", "agent", {
          url: prUrl,
          branch: meta.worktree.branch,
        });
      }
      await this.removeWorktree(meta.worktree).catch(() => {});
      if (finalized.unchanged && requiresCodeChange(session)) {
        this.reportNoCommits(session, meta.worktree.branch);
        return;
      }
    }
    this.sendStatus(
      sessionId,
      "completed",
      prUrl
        ? { pullRequestUrl: prUrl, branch: meta.worktree?.branch, baseBranch: meta.worktree?.baseBranch }
        : undefined,
    );
    this.sendEvent(sessionId, "state", "system", {
      status: "completed",
      pullRequestUrl: prUrl ?? undefined,
    });
    void this.reportOodaOutcome(session, "completed", {
      pullRequestUrl: prUrl,
      branch: meta.worktree?.branch ?? null,
    });
  }

  /**
   * Startup sweep: re-adopt runs whose detached wrappers outlived the last
   * runner generation. Journal replay happens BEFORE reconciliation — a
   * completion that landed while no runner was alive is honored, never
   * orphan-marked (that ordering is the false-death fix).
   */
  private async adoptOrphanedRuns(): Promise<void> {
    const base = runnerStateDir("BOB_RUNNER_SUPERVISE_DIR", "runs");
    if (!existsSync(base)) return;

    for (const name of readdirSync(base)) {
      const runDir = join(base, name);
      let adoption;
      try {
        adoption = await adoptSupervisedRun(runDir);
      } catch (err) {
        console.error(
          `[bob-gw] Adoption failed for ${name}:`,
          err instanceof Error ? err.message : err,
        );
        continue;
      }
      if (!adoption) continue;
      const sessionId = adoption.meta.sessionId;
      const pump = this.makeAdoptionPump(sessionId);

      if (adoption.kind !== "live") {
        // Dead wrapper: the journal is the whole story. Replay unconsumed
        // entries before deciding fate (replay-before-reconcile).
        for (const entry of adoption.replayed) {
          if (entry.ev === "data" && entry.b64) {
            pump.feed(
              Buffer.from(entry.b64, "base64").toString(),
              entry.stream ?? "stdout",
              true,
            );
          }
        }
        writeConsumedOffset(runDir, journalLength(runDir));
      }

      if (adoption.kind === "live") {
        console.log(`[bob-gw] Adopted live run ${sessionId} (wrapper survived restart)`);
        this.activeSessions.set(sessionId, { supervised: true });
        this.supervisedSessions.add(sessionId);
        this.sendStatus(sessionId, "running", { reason: "adopted" });

        const proc = adoption.proc;
        const writeStdin = (data: string) => void proc.stdin!.write(data);
        // Snapshot entries (journal since last consumed offset) arrive first
        // in replay mode — permission requests already resolved before the
        // restart stay silent; snapshot_end flips to live and re-announces
        // whichever requests are genuinely still open, so an approval sent
        // AFTER the deploy still resumes the run.
        let replayMode = true;
        proc.on("snapshot_end", (count: number) => {
          replayMode = false;
          writeConsumedOffset(runDir, count);
          pump.flushPending();
        });
        proc.stdout!.on("data", (d: Buffer) => pump.feed(d.toString(), "stdout", replayMode));
        proc.stderr!.on("data", (d: Buffer) => pump.feed(d.toString(), "stderr", replayMode));
        proc.subscribe(adoption.consumed);
        this.sessionHandles.set(sessionId, {
          write: (text) => {
            writeStdin(
              JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n",
            );
            return true;
          },
          kill: () => adoption.meta.runtime === "t3"
            ? writeStdin(JSON.stringify({ type: "stop" }) + "\n")
            : void proc.kill("SIGTERM"),
          respondPermission: (requestId, behavior, message) =>
            pump.respond(requestId, behavior, message, writeStdin),
        });
        proc.on("close", (exitCode) => {
          const meta = adoption.meta;
          const stopReq = this.stopRequested.has(sessionId);
          this.activeSessions.delete(sessionId);
          this.sessionHandles.delete(sessionId);
          this.stopRequested.delete(sessionId);
          this.supervisedSessions.delete(sessionId);
          const done = stopReq
            ? Promise.resolve(
                this.sendStatus(sessionId, "interrupted", { reason: "stopped_by_user" }),
              )
            : exitCode === 0
              ? this.finalizeAdoptedRun(meta, sessionId)
              : Promise.resolve(
                  this.sendStatus(sessionId, "error", {
                    code: "AGENT_ERROR",
                    error: `Agent exited with code ${exitCode} (adopted run)`,
                  }),
                );
          void Promise.resolve(done)
            .catch(() => {})
            .finally(() => rmSync(runDir, { recursive: true, force: true }));
        });
      } else if (adoption.kind === "finished") {
        console.log(`[bob-gw] Adopted finished run ${sessionId} (exit ${adoption.exitCode})`);
        if (adoption.exitCode === 0) {
          await this.finalizeAdoptedRun(adoption.meta, sessionId).catch(() => {});
        } else {
          this.sendStatus(sessionId, "error", {
            code: "AGENT_ERROR",
            error: `Agent exited with code ${adoption.exitCode} while unsupervised`,
          });
        }
        rmSync(runDir, { recursive: true, force: true });
      } else {
        // The wrapper itself died (kill -9, reboot) with no exit on record:
        // fate honestly unknown → interrupted, retryable. Never "failed by
        // timeout" — silence is not failure.
        console.log(`[bob-gw] Orphaned run ${sessionId} — reporting interrupted`);
        this.sendStatus(sessionId, "interrupted", { reason: "orphaned", retryable: true });
        this.sendEvent(sessionId, "state", "system", { status: "interrupted", reason: "orphaned" });
        rmSync(runDir, { recursive: true, force: true });
      }
    }
  }

  /** Bounded append; only the tail matters for classifying a failure. */
  /** BOB-76: stop a run that spent past the per-run budget cap. */
  private stopRunawayRun(sessionId: string, weightedTokens: number): void {
    const handle = this.sessionHandles.get(sessionId);
    if (!handle) return;
    console.warn(`[bob-gw] Stopping ${sessionId}: ${Math.round(weightedTokens)} weighted tokens passed the per-run budget cap`);
    this.sendStatus(sessionId, "failed", { reason: "budget_runaway", retryable: false });
    handle.kill();
  }

  private captureOutput(sessionId: string, chunk: string): void {
    this.nativeSessions.feed(sessionId, chunk);
    const next = `${this.runOutputTail.get(sessionId) ?? ""}${chunk}`;
    this.runOutputTail.set(sessionId, next.slice(-8_000));
  }

  /** Hand a finished run to the credit latch, then drop its buffered output. */
  private finishRunOutcome(sessionId: string, agentType: string, exitCode: number | null): void {
    this.credentials.noteRunOutcome(agentType, exitCode, this.runOutputTail.get(sessionId) ?? "");
    this.runOutputTail.delete(sessionId);
    this.nativeSessions.forget(sessionId);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      // Snapshot rides the heartbeat (probe results are cached ~5 min), which
      // is how the gateway keeps the dashboard's agent health current.
      void this.credentials
        .hostSnapshot()
        .then((hostSnapshot) =>
          this.send({ type: "ping", ts: new Date().toISOString(), hostSnapshot } as never),
        )
        .catch(() => this.send({ type: "ping", ts: new Date().toISOString() }));
    }, HEARTBEAT_INTERVAL_MS);
  }

  private cleanup(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.helloTimer) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
    this.authenticated = false;
  }

  private handleMessage(msg: ServerMessage): void {
    switch (msg.type) {
      case "hello_ok":
        this.authenticated = true;
        if (this.helloTimer) {
          clearTimeout(this.helloTimer);
          this.helloTimer = null;
        }
        console.log(`[bob-gw] Authenticated as user ${(msg as any).userId}`);
        // Replay everything the gateway never acked — this runs BEFORE any
        // reconciliation, so a completion journaled during the outage lands
        // before anything could orphan-mark the run.
        this.replayUnacked();
        break;
      case "agent_auth_start": {
        const m = msg as { requestId: string; provider: string };
        this.credentials.startAuth(m.requestId, m.provider);
        break;
      }
      case "agent_auth_input": {
        const m = msg as { requestId: string; value: string };
        this.credentials.submitCode(m.requestId, m.value);
        break;
      }
      case "agent_auth_cancel": {
        const m = msg as { requestId: string };
        this.credentials.cancelAuth(m.requestId);
        break;
      }
      case "dispatch_control": {
        const m = msg as { requestId: string; action: "start" | "stop" };
        void this.dispatch.apply(m.requestId, m.action).catch((error: unknown) => {
          console.error(
            "[bob-gw] dispatch control failed:",
            error instanceof Error ? error.message : error,
          );
        });
        break;
      }
      case "proxy_control": {
        const m = msg as {
          requestId: string;
          action: ProxyControlAction;
          accountId?: string;
        };
        if (!this.proxyControl) {
          this.send({
            type: "proxy_control_result",
            requestId: m.requestId,
            ok: false,
            detail: "this host is not routed through an inference proxy",
          } as never);
          break;
        }
        void this.proxyControl.apply(m.requestId, m.action, m.accountId).catch((error: unknown) => {
          console.error(
            "[bob-gw] proxy control failed:",
            error instanceof Error ? error.message : error,
          );
        });
        break;
      }
      // Sign-in answers go back to the one request that asked; the gateway
      // never broadcasts them, because `start` carries the sign-in URL.
      case "proxy_sign_in": {
        const m = msg as ServerProxySignIn;
        if (!this.proxyControl) {
          this.send({
            type: "proxy_sign_in_result",
            requestId: m.requestId,
            ok: false,
            detail: "this host is not routed through an inference proxy",
          } as never);
          break;
        }
        void this.proxyControl
          .signIn(m.requestId, {
            step: m.step,
            provider: m.provider,
            accountId: m.accountId,
            state: m.state,
            redirectUrl: m.redirectUrl,
          })
          .catch((error: unknown) => {
            console.error("[bob-gw] proxy sign-in failed:", error instanceof Error ? error.message : error);
          });
        break;
      }
      // Owner-only proxy management: an action name and checked parameters,
      // answered to the one request that asked, never broadcast.
      case "proxy_manage": {
        const m = msg as ServerProxyManage;
        if (!this.proxyControl) {
          this.send({
            type: "proxy_manage_result",
            requestId: m.requestId,
            ok: false,
            detail: "this host is not routed through an inference proxy",
          } as never);
          break;
        }
        void this.proxyControl
          .manage(m.requestId, { action: m.action, accountId: m.accountId, params: m.params })
          .catch((error: unknown) => {
            console.error("[bob-gw] proxy manage failed:", error instanceof Error ? error.message : error);
          });
        break;
      }
      // Like sign-in: answered to the one request that asked, never broadcast.
      case "proxy_logs": {
        const m = msg as ServerProxyLogs;
        if (!this.proxyControl) {
          this.send({
            type: "proxy_logs_result",
            requestId: m.requestId,
            ok: false,
            detail: "this host is not routed through an inference proxy",
          } as never);
          break;
        }
        void this.proxyControl.logs(m.requestId, { after: m.after, limit: m.limit }).catch((error: unknown) => {
          console.error("[bob-gw] proxy logs failed:", error instanceof Error ? error.message : error);
        });
        break;
      }
      case "event_ack": {
        const ack = msg as { type: "event_ack"; sessionId: string; sendSeq: number };
        if (typeof ack.sessionId === "string" && typeof ack.sendSeq === "number") {
          this.handleEventAck(ack.sessionId, ack.sendSeq);
        }
        break;
      }
      case "error":
        console.error(`[bob-gw] Server error: ${(msg as any).code} - ${(msg as any).message}`);
        // An error before hello_ok means our registration failed — the socket
        // is useless. Reconnect (with backoff) rather than idling unregistered.
        if (!this.authenticated) {
          this.ws?.terminate();
        }
        break;
      case "session_available":
        void this.handleSessionAvailable(msg as ServerSessionAvailable);
        break;
      case "session_stop":
        this.handleSessionStop((msg as { sessionId: string }).sessionId);
        break;
      case "event":
        this.handleInboundEvent(
          msg as { sessionId: string; eventType: string; payload: Record<string, unknown> },
        );
        break;
      case "pong":
        break;
    }
  }

  /** User asked to stop a run: kill the agent process; the run's exit path
   *  sees `stopRequested` and reports `interrupted` instead of error. */
  private handleSessionStop(sessionId: string): void {
    const handle = this.sessionHandles.get(sessionId);
    if (!handle) {
      console.log(`[bob-gw] Stop requested for unknown session ${sessionId} (already finished?)`);
      return;
    }
    console.log(`[bob-gw] Stopping session ${sessionId} (user request)`);
    this.stopRequested.add(sessionId);
    this.sendEvent(sessionId, "state", "system", { status: "stopping", reason: "user_request" });
    handle.kill();
  }

  /** Browser → daemon frames relayed by the gateway: `input` (steering a
   *  running agent) and `approval` (resolving a permission_request). */
  private handleInboundEvent(msg: {
    sessionId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): void {
    if (msg.eventType === "approval") {
      const requestId = typeof msg.payload?.requestId === "string" ? msg.payload.requestId : "";
      // Default DENY on a permission boundary: only an explicit "allow"
      // approves. A malformed/missing/garbage decision must never be treated as
      // approval (the old `=== "deny" ? deny : allow` failed open).
      const decision = msg.payload?.decision === "allow" ? "allow" : "deny";
      const message = typeof msg.payload?.message === "string" ? msg.payload.message : undefined;
      const handle = this.sessionHandles.get(msg.sessionId);
      const resolved =
        requestId !== "" && (handle?.respondPermission?.(requestId, decision, message) ?? false);
      if (resolved) {
        console.log(`[bob-gw] Permission ${decision} for ${msg.sessionId} (${requestId})`);
        this.sendEvent(msg.sessionId, "permission_resolved", "client", {
          requestId,
          decision,
          ...(message ? { message } : {}),
        });
        if (decision === "allow") {
          this.sendStatus(msg.sessionId, "running");
        }
        // A denied tool doesn't end the run — the agent continues and decides
        // what to do without that tool; its own result/exit sets final state.
      } else {
        // Double-send of an already-resolved request lands here — benign.
        console.log(
          `[bob-gw] Approval for ${msg.sessionId} not applied (unknown/resolved request ${requestId})`,
        );
      }
      return;
    }
    if (msg.eventType !== "input") return;
    const text = typeof msg.payload?.data === "string" ? msg.payload.data : "";
    if (!text.trim()) return;

    const handle = this.sessionHandles.get(msg.sessionId);
    const accepted = handle?.write(text) ?? false;
    if (accepted) {
      console.log(`[bob-gw] Steering input accepted for session ${msg.sessionId}`);
      // Persist the user's message into the session transcript (the gateway's
      // relay of the original input frame is delivery-only, never persisted).
      this.sendEvent(msg.sessionId, "input", "client", {
        data: text,
        clientInputId: msg.payload?.clientInputId,
      });
    } else {
      console.log(`[bob-gw] Steering input rejected for session ${msg.sessionId} (no live agent or unsupported)`);
      this.sendEvent(msg.sessionId, "error", "system", {
        code: "STEER_UNAVAILABLE",
        message: handle
          ? "This agent type doesn't support follow-up input mid-run."
          : "No running agent for this session — it may have already finished.",
      });
    }
  }

  /** Cache of agentType -> runnable on this host (binaries don't come and go mid-process). */
  private readonly agentRunnable = new Map<string, boolean>();

  private canRunAgent(agentType: string): boolean {
    if (this.config.t3) return true;
    const cached = this.agentRunnable.get(agentType);
    if (cached !== undefined) return cached;

    let ok = this.adapters.has(agentType);
    if (!ok) {
      // Falls through to the CLI path: check the binary it would spawn.
      const { command } = buildCliCommand(agentType, "", { personaConfig: undefined });
      const prepend = process.env.BOB_AGENT_PATH_PREPEND;
      const pathDirs = [
        ...(prepend ? prepend.split(":") : []),
        ...(process.env.PATH ?? "").split(":"),
      ];
      ok = canRunAgentBinary(command, pathDirs, (p) => {
        try {
          accessSync(p, fsConstants.X_OK);
          return true;
        } catch {
          return false;
        }
      });
    }
    this.agentRunnable.set(agentType, ok);
    return ok;
  }

  /**
   * Drop the bob-check shim into the worktree so ANY agent can run structured
   * typecheck/lint/test/build (`./.bob/bin/bob-check`) whose progress streams
   * to the cockpit as `check` events. Best-effort.
   */
  private installBobCheck(worktreePath: string): string | null {
    try {
      const cliPath = fileURLToPath(new URL("./bob-check-cli.mjs", import.meta.url));
      const binDir = join(worktreePath, ".bob", "bin");
      mkdirSync(binDir, { recursive: true });
      const shim = join(binDir, "bob-check");
      writeFileSync(shim, `#!/bin/sh\nexec node "${cliPath}" "$@"\n`);
      chmodSync(shim, 0o755);
      return shim;
    } catch (err) {
      console.warn(`[bob-gw] bob-check install failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  private async handleSessionAvailable(session: ServerSessionAvailable): Promise<void> {
    return withTraceSpan("session.dispatch", () => this.executeSessionAvailable(session), {
      carrier: readDispatchTrace(session.personaConfig),
      kind: "consumer",
      link: true,
      attributes: {
        "session.id": session.sessionId, "messaging.operation": "process",
        ...(session.workspaceId ? { "workspace.id": session.workspaceId } : {}),
        ...(session.workItemId ? { "work_item.id": session.workItemId } : {}),
        ...(session.issueId ? { "issue.id": session.issueId } : {}),
        ...(session.forgeGraphWorkItemId ? { "forgegraph.work_item.id": session.forgeGraphWorkItemId } : {}),
      },
    });
  }

  private async executeSessionAvailable(session: ServerSessionAvailable): Promise<void> {
    // Gateway offers retry while a claim is in flight. Reserve below before
    // awaiting any setup, and never launch a second execution for that ID.
    if (this.activeSessions.has(session.sessionId)) return;
    if (this.activeSessions.size >= this.config.maxConcurrent) {
      console.log(`[bob-gw] At capacity (${this.config.maxConcurrent}), skipping ${session.sessionId}`);
      return;
    }

    // Never claim work this runner can't execute — the session stays pending
    // and the gateway offers it to a daemon that can (see canRunAgentBinary).
    const wantedAgent = session.agentType || "claude";
    if (!this.canRunAgent(wantedAgent)) {
      console.log(
        `[bob-gw] Declining ${session.sessionId}: no "${wantedAgent}" adapter or binary on this runner`,
      );
      return;
    }

    console.log(`[bob-gw] Claiming session ${session.sessionId}: ${session.title}`);
    // Count the run against capacity immediately (adapter runs previously
    // never registered here, so maxConcurrent only throttled CLI runs).
    this.activeSessions.set(session.sessionId, { supervised: true });
    this.sendDurable(session.sessionId, {
      type: "session_claimed",
      sessionId: session.sessionId,
    });
    this.sendStatus(session.sessionId, "starting");

    // Attach the active dispatch trace before setup can fail.
    // Record an agentRun so this shows in Recent Outcomes (via <agent>), the
    // same surface the task-runner reports to. workItemId uses the identifier
    // (publicApiCreateRun matches it to the work item by externalId).
    const bobRunId = await this.bobReporter
      .startRun({
        workItemId: session.workItemId ?? session.identifier ?? session.sessionId,
        agentType: wantedAgent,
        title: session.title,
        agentConfig: { sessionId: session.sessionId },
      })
      .catch(() => null);

    if (session.branch !== undefined) {
      try {
        await assertValidWorktreeBranch((cwd, args) => this.git(cwd, args), homedir(), session.branch);
      } catch {
        const failure = {
          code: "INVALID_BRANCH", phase: "worktree_admission", modelStarted: false, retryable: false,
          error: INVALID_BRANCH_ERROR,
        };
        console.error(`[bob-gw] branch admission failed for session ${session.sessionId}`);
        this.sendStatus(session.sessionId, "error", failure);
        this.sendEvent(session.sessionId, "error", "system", failure);
        await this.bobReporter.finishRun(bobRunId, "failed", failure).catch(() => {});
        this.activeSessions.delete(session.sessionId);
        return;
      }
    }

    // When the server mapped a repo + branch, run in an isolated git worktree
    // off that repo so the agent never touches the runner's own checkout and so
    // we can push the branch + open a PR. Otherwise fall back to the legacy dir.
    let workDir: string;
    let worktree: WorktreeContext | null = null;
    if (
      session.branch &&
      existsSync(session.workingDirectory) &&
      existsSync(join(session.workingDirectory, ".git"))
    ) {
      try {
        const repoPath = session.workingDirectory;
        worktree = await withTraceSpan("session.worktree.prepare", async () => {
          const baseBranch = await this.detectBaseBranch(repoPath);
          return this.setupWorktree(repoPath, session.branch!, baseBranch);
        }, { attributes: { "session.id": session.sessionId } });
        workDir = worktree.path;
        console.log(`[bob-gw] worktree ready: ${workDir} (branch ${worktree.branch})`);
        this.installBobCheck(worktree.path);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[bob-gw] worktree setup failed: ${msg}`);
        this.sendStatus(session.sessionId, "error", { code: "WORKTREE_ERROR", error: msg });
        this.sendEvent(session.sessionId, "error", "system", { code: "WORKTREE_ERROR", message: msg });
        await this.bobReporter.finishRun(bobRunId, "failed", { code: "WORKTREE_ERROR", error: msg }).catch(() => {});
        this.activeSessions.delete(session.sessionId);
        return;
      }
    } else {
      workDir = this.resolveWorkDir(session);
      if (!existsSync(workDir)) {
        console.error(`[bob-gw] Working directory not found: ${workDir}`);
        this.sendStatus(session.sessionId, "error", { code: "WORKING_DIRECTORY_ERROR" });
        await this.bobReporter.finishRun(bobRunId, "failed", { code: "WORKING_DIRECTORY_ERROR" }).catch(() => {});
        this.activeSessions.delete(session.sessionId);
        return;
      }
      if (session.branch) {
        await this.gitCheckoutBranch(workDir, session.branch).catch(() => {});
      }
    }

    const prompt = this.buildPrompt(session);
    const adapterId = session.agentType || "claude";
    const adapter = adapterId !== "codex" ? this.adapters.get(adapterId) : undefined;

    this.sendStatus(session.sessionId, "running");
    this.sendEvent(session.sessionId, "state", "system", { status: "running" });

    let runOutput = "";
    const collect = (s: string) => {
      runOutput += s;
      if (runOutput.length > 200_000) runOutput = runOutput.slice(-200_000);
    };

    const startTime = Date.now();
    // Stream file-level progress to the cockpit while the agent works: a
    // batched fs.watch on the worktree emits `file_changes` (touched paths,
    // cumulative +/- vs base, last commit) every ~2 s. Best-effort — a watcher
    // failure only means no live file heat for this session.
    // Every check-events line the agent produces is forwarded live; the run
    // also keeps them so the end-of-run rollup (summarizeChecks → one
    // `check` event with phase "all") is persisted for the PR pipeline and
    // for wall reloads that missed the stream.
    const checkEvents: CheckEvent[] = [];
    const watchHandle = worktree
      ? watchWorktree({
          path: worktree.path,
          branch: worktree.branch,
          baseBranch: worktree.baseBranch,
          emit: (payload) =>
            this.sendEvent(session.sessionId, "file_changes", "agent", payload as unknown as Record<string, unknown>),
          emitCheck: (event) => {
            if (checkEvents.length < 20_000) checkEvents.push(event);
            this.sendEvent(session.sessionId, "check", "agent", event as unknown as Record<string, unknown>);
          },
          log: (m) => console.log(m),
        })
      : null;
    const emitCheckSummary = () => {
      try {
        watchHandle?.drainChecks();
        if (!checkEvents.length) return;
        const summary = summarizeChecks(checkEvents.filter((e) => e.phase !== "all"));
        this.sendEvent(session.sessionId, "check", "agent", {
          v: 2,
          phase: "all",
          event: "run_finished",
          at: new Date().toISOString(),
          adapter: "runner",
          status: summary.status,
          summary,
        });
      } catch (err) {
        console.warn(`[bob-gw] check summary failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    try {
      await withTraceSpan("session.execute", async () => {
        if (this.config.t3) {
          await this.runWithT3(session, workDir, prompt, collect, worktree);
        } else if (adapter) {
          await this.runWithAdapter(session, adapter, workDir, prompt, collect, worktree);
        } else {
          await this.runWithCli(session, workDir, prompt, collect);
        }
      }, { attributes: { "session.id": session.sessionId } });

      if (this.stopRequested.has(session.sessionId)) {
        await this.reportInterrupted(session, bobRunId, runOutput, startTime);
        return;
      }

      if (session.sessionType === "planning") {
        const tasks = extractPlanningDrafts(runOutput);
        if (tasks.length > 0) {
          this.sendEvent(session.sessionId, "planning_drafts", "agent", { tasks });
        }
      }

      emitCheckSummary();

      // Worktree path: push the branch and open a PR if commits were produced.
      let prUrl: string | null = null;
      if (worktree) {
        const finalized = await this.finalizeWorktreePr(session, worktree).catch((e) => {
          console.warn(`[bob-gw] PR finalize failed: ${e instanceof Error ? e.message : e}`);
          return { prUrl: null, unchanged: false };
        });
        prUrl = finalized.prUrl;
        if (prUrl) {
          this.sendEvent(session.sessionId, "pull_request", "agent", {
            url: prUrl,
            branch: worktree.branch,
          });
        }
        // A research run that changed nothing did not do its job; reporting it
        // completed hid a day-long read-only-worktree outage (BOB-49).
        if (finalized.unchanged && requiresCodeChange(session)) {
          this.reportNoCommits(session, worktree.branch);
          await this.bobReporter.pushLog(bobRunId, runOutput).catch(() => {});
          await this.bobReporter
            .finishRun(bobRunId, "failed", { code: "NO_COMMITS", error: NO_COMMITS_ERROR })
            .catch(() => {});
          void this.reportToBizPulse(session, "failed", Date.now() - startTime);
          void this.recordSkillfleetRun(session, "failure", Date.now() - startTime);
          return;
        }
      }

      // Include branch + base so the gateway can record the PR in bob's
      // pull_requests table (this path opens the PR on the git host but the
      // gateway owns the DB tracking).
      this.sendStatus(
        session.sessionId,
        "completed",
        prUrl
          ? {
              pullRequestUrl: prUrl,
              branch: worktree?.branch,
              baseBranch: worktree?.baseBranch,
            }
          : undefined,
      );
      this.sendEvent(session.sessionId, "state", "system", {
        status: "completed",
        pullRequestUrl: prUrl ?? undefined,
      });
      console.log(`[bob-gw] Session ${session.sessionId} completed${prUrl ? ` → ${prUrl}` : ""}`);
      await this.bobReporter.pushLog(bobRunId, runOutput).catch(() => {});
      await this.bobReporter
        .finishRun(bobRunId, "completed", { pullRequestUrl: prUrl ?? undefined })
        .catch(() => {});
      void this.reportToBizPulse(session, "completed", Date.now() - startTime);
      void this.recordSkillfleetRun(session, "success", Date.now() - startTime);
      void this.reportOodaOutcome(session, "completed", {
        pullRequestUrl: prUrl,
        branch: worktree?.branch ?? null,
      });
    } catch (err) {
      // A user-requested stop kills the process, which surfaces here as a
      // non-zero exit — that's an interruption, not an agent failure.
      if (this.stopRequested.has(session.sessionId)) {
        await this.reportInterrupted(session, bobRunId, runOutput, startTime);
        return;
      }
      const baseMsg = err instanceof Error ? err.message : String(err);
      // "Agent exited with code N" alone is useless for diagnosis. When the
      // failure is a bare exit, append the tail of the agent's own output
      // (usually its last error lines) so the surfaced error is actionable.
      const tail = /exited with code/.test(baseMsg)
        ? outputTail(runOutput)
        : "";
      const errMsg = tail ? `${baseMsg} — ${tail}` : baseMsg;
      emitCheckSummary();
      console.error(`[bob-gw] Session ${session.sessionId} failed: ${errMsg}`);
      this.sendStatus(session.sessionId, "error", { code: "AGENT_ERROR", error: errMsg });
      this.sendEvent(session.sessionId, "error", "system", { code: "AGENT_ERROR", message: errMsg });
      await this.bobReporter.pushLog(bobRunId, runOutput).catch(() => {});
      await this.bobReporter.finishRun(bobRunId, "failed", { error: errMsg }).catch(() => {});
      void this.reportToBizPulse(session, "failed", Date.now() - startTime);
      void this.recordSkillfleetRun(session, "failure", Date.now() - startTime);
      void this.reportOodaOutcome(session, "failed");
    } finally {
      watchHandle?.stop();
      // A lost supervisor socket does not mean the remote T3 run has stopped.
      if (worktree && !this.supervisedRunStillLive(this.superviseDir(session.sessionId))) {
        await this.removeWorktree(worktree).catch(() => {});
      }
      this.activeSessions.delete(session.sessionId);
      this.sessionHandles.delete(session.sessionId);
      this.stopRequested.delete(session.sessionId);
      this.supervisedSessions.delete(session.sessionId);
      // Reclaim the supervisor dir ONLY if the run genuinely ended. If the loop
      // ended because we lost the wrapper socket while the wrapper + agent are
      // still alive (a disconnect, not a child exit), deleting the dir would
      // destroy a live run's journal and make re-adoption impossible — the
      // false-death this slice exists to prevent. A still-live run is left for
      // the next adoption sweep.
      const dir = this.superviseDir(session.sessionId);
      if (this.supervisedRunStillLive(dir)) {
        console.warn(
          `[bob-gw] Session ${session.sessionId}: wrapper still supervising a live child (socket lost) — leaving supervise dir for re-adoption`,
        );
      } else {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  /** Terminal error for a run that was expected to change code but did not. */
  private reportNoCommits(session: ServerSessionAvailable, branch: string): void {
    console.error(`[bob-gw] Session ${session.sessionId} failed: ${NO_COMMITS_ERROR} on ${branch}`);
    this.sendStatus(session.sessionId, "error", { code: "NO_COMMITS", error: NO_COMMITS_ERROR, branch });
    this.sendEvent(session.sessionId, "error", "system", { code: "NO_COMMITS", message: NO_COMMITS_ERROR });
    void this.reportOodaOutcome(session, "failed", { pullRequestUrl: null, branch });
  }

  private async reportInterrupted(
    session: ServerSessionAvailable,
    bobRunId: string | null,
    runOutput: string,
    startTime: number,
  ): Promise<void> {
    console.log(`[bob-gw] Session ${session.sessionId} interrupted by user`);
    this.sendStatus(session.sessionId, "interrupted", { reason: "stopped_by_user" });
    this.sendEvent(session.sessionId, "state", "system", {
      status: "interrupted",
      reason: "stopped_by_user",
    });
    await this.bobReporter.pushLog(bobRunId, runOutput).catch(() => {});
    await this.bobReporter
      .finishRun(bobRunId, "failed", { reason: "stopped_by_user" })
      .catch(() => {});
    void this.reportToBizPulse(session, "failed", Date.now() - startTime);
    void this.recordSkillfleetRun(session, "failure", Date.now() - startTime);
  }

  /** Detect the repo's default branch (origin/HEAD), falling back to main/master. */
  private async detectBaseBranch(repoPath: string): Promise<string> {
    const head = await this
      .git(repoPath, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
      .then((s) => s.trim().replace(/^origin\//, ""))
      .catch(() => "");
    if (head) return head;
    for (const candidate of ["main", "master"]) {
      const ok = await this
        .git(repoPath, ["rev-parse", "--verify", `origin/${candidate}`])
        .then(() => true)
        .catch(() => false);
      if (ok) return candidate;
    }
    return "main";
  }

  /** Create an isolated git worktree on a fresh feature branch off the base. */
  private async setupWorktree(
    repoPath: string,
    branch: string,
    baseBranch: string,
  ): Promise<WorktreeContext> {
    const repoName = basename(repoPath);
    const safeBranch = worktreeDirectoryName(branch);
    const wtPath = join(homedir(), ".bob", "worktrees", repoName, safeBranch);

    await this.git(repoPath, ["fetch", "origin", baseBranch]).catch(() => {});

    if (existsSync(wtPath)) {
      await this.git(repoPath, ["worktree", "remove", "--force", wtPath]).catch(() => {});
      rmSync(wtPath, { recursive: true, force: true });
    }

    // Clearing wtPath is not enough: git refuses `worktree add -B <branch>`
    // when ANY other worktree claims that branch, and the claim outlives the
    // directory. A leftover repair worktree held one work item's branch on
    // 2026-08-30 and every dispatch failed — 17 runs across all four agents,
    // none of which could have fixed it.
    await releaseBranchFromStaleWorktrees(
      (cwd, args) => this.git(cwd, args),
      repoPath,
      branch,
      wtPath,
    );

    mkdirSync(dirname(wtPath), { recursive: true });

    // Prefer forking from origin/<base>; fall back to the local base branch.
    try {
      await this.git(repoPath, ["worktree", "add", "-B", branch, wtPath, `origin/${baseBranch}`]);
    } catch {
      await this.git(repoPath, ["worktree", "add", "-B", branch, wtPath, baseBranch]);
    }
    return { path: wtPath, repoPath, branch, baseBranch };
  }

  /**
   * Push the worktree branch and open a PR if the agent produced commits.
   * `unchanged` is true when the branch has no commits or no net diff vs base.
   */
  private async finalizeWorktreePr(
    session: ServerSessionAvailable,
    worktree: WorktreeContext,
  ): Promise<{ prUrl: string | null; unchanged: boolean }> {
    // Internal repair/review sessions must NEVER open a PR from their throwaway
    // session branch: a repair pushes its fix to the TARGET PR's own branch and a
    // review only posts a git-host review — the `bob/repair/*` / `bob/review/*`
    // worktree branch is scratch. Opening a PR from it created hundreds of empty,
    // un-mergeable artifacts that clogged the auto-merge queue (the diff-based
    // guards were unreliable — base advances mid-session, refs go stale). Gate on
    // the branch prefix, which is unambiguous.
    if (
      worktree.branch.startsWith("bob/repair/") ||
      worktree.branch.startsWith("bob/review/")
    ) {
      console.log(
        `[bob-gw] ${worktree.branch} is an internal repair/review session branch; skipping PR (work lands on the target PR's own branch)`,
      );
      return { prUrl: null, unchanged: false };
    }

    const ahead = (
      await this.git(worktree.path, [
        "rev-list",
        "--count",
        `origin/${worktree.baseBranch}..HEAD`,
      ]).catch(() => "0")
    ).trim();
    if (!ahead || ahead === "0") {
      console.log(`[bob-gw] No commits on ${worktree.branch}; skipping PR`);
      return { prUrl: null, unchanged: true };
    }

    // Commits ahead ≠ a real change. A repair/review session pushes its actual
    // fix to the PR's OWN branch and can leave only a merge commit (from pulling
    // base in to resolve conflicts) on this throwaway session branch — which is
    // ahead-of-base but has an EMPTY net diff, producing an empty, un-mergeable
    // artifact PR that clogs the auto-merge queue.
    //
    // Re-fetch base first: it can advance while the agent runs for minutes, so
    // the worktree's origin/<base> is stale by now. Then compare TREES with a
    // two-dot `git diff origin/<base> HEAD` — this matches what the git host
    // computes for the PR (0 files), unlike a three-dot merge-base diff against
    // a stale ref, which is why v1 (PR #58) still let empty PRs through.
    await this.git(worktree.path, ["fetch", "origin", worktree.baseBranch]).catch(
      () => {},
    );
    const emptyDiff = await this.git(worktree.path, [
      "diff",
      "--quiet",
      `origin/${worktree.baseBranch}`,
      "HEAD",
    ])
      .then(() => true)
      .catch(() => false);
    if (emptyDiff) {
      console.log(
        `[bob-gw] No net diff on ${worktree.branch} vs ${worktree.baseBranch}; skipping PR`,
      );
      return { prUrl: null, unchanged: true };
    }

    const identifier = trackerIdentifierForSession(session);
    if (identifier) await this.ensureCommitTrailer(worktree, identifier);

    await this.git(worktree.path, ["push", "-u", "origin", worktree.branch, "--force"]);

    const remote = (
      await this.git(worktree.repoPath, ["remote", "get-url", "origin"])
    ).trim();
    const prUrl = await this.createPullRequest(
      worktree.path,
      remote,
      worktree.branch,
      worktree.baseBranch,
      pullRequestTitle(session, worktree.branch),
      pullRequestBody(session, session.description ?? "Automated by Bob agent."),
      // The shared Forgejo token may open PRs only for tracker work: it is what
      // gets an imported issue its PR from an SSH checkout, while internal
      // items keep their push-only behaviour on those repos unchanged.
      identifier ? process.env.BOB_FORGEJO_TOKEN : undefined,
    );
    return { prUrl, unchanged: false };
  }

  /**
   * Backstop for the commit trailer the prompt asks for: if no commit in the
   * pushed range mentions the issue, amend `Refs: GMA-612` onto the head so
   * Kanbanger can link the push. Only the unpushed head is rewritten, hooks
   * are skipped (the agent's commit already passed them), and any failure
   * leaves the branch exactly as the agent made it.
   */
  private async ensureCommitTrailer(worktree: WorktreeContext, identifier: string): Promise<void> {
    try {
      const log = await this.git(worktree.path, [
        "log",
        "--format=%B",
        `origin/${worktree.baseBranch}..HEAD`,
      ]);
      if (rangeReferencesIssue(log, identifier)) return;
      await this.git(worktree.path, [
        "commit",
        "--amend",
        "--no-edit",
        "--no-verify",
        "--trailer",
        commitTrailer(identifier),
      ]);
    } catch (err) {
      console.warn(
        `[bob-gw] could not add the ${identifier} trailer on ${worktree.branch}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Open a PR for the pushed branch, host-aware:
   * - github.com → `gh pr create` (the runner host is authenticated)
   * - Forgejo/Gitea over HTTPS with a token in the remote URL → REST API
   * - Forgejo/Gitea without one, when the caller passes `fallbackToken`
   *   (tracker work only: BOB_FORGEJO_TOKEN) → REST API
   * - otherwise (e.g. SSH gitea without a token) → push-only, PR opened manually;
   *   for tracker work the Worker's reconcileTrackerPullRequests opens it later
   */
  private async createPullRequest(
    worktreePath: string,
    remoteUrl: string,
    head: string,
    base: string,
    prTitle: string,
    body: string,
    fallbackToken?: string,
  ): Promise<string | null> {
    const parsed = this.parseRemote(remoteUrl);
    if (!parsed) {
      console.warn(`[bob-gw] could not parse remote for PR`);
      return null;
    }
    const { host, owner, repo } = parsed;
    const token = parsed.token ?? (host !== "github.com" ? fallbackToken : undefined);

    if (host === "github.com") {
      try {
        const out = await this.run(
          "gh",
          ["pr", "create", "--repo", `${owner}/${repo}`, "--head", head, "--base", base, "--title", prTitle, "--body", body],
          worktreePath,
        );
        return (out.match(/https?:\/\/\S+/) || [])[0] ?? null;
      } catch (e) {
        console.warn(`[bob-gw] gh pr create failed: ${e instanceof Error ? e.message : e}`);
        return null;
      }
    }

    if (token) {
      const res = await fetch(`https://${host}/api/v1/repos/${owner}/${repo}/pulls`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `token ${token}` },
        body: JSON.stringify({ head, base, title: prTitle, body }),
      });
      if (!res.ok) {
        console.warn(`[bob-gw] Gitea PR create ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
        return null;
      }
      const pr = (await res.json()) as { html_url?: string; url?: string };
      return pr.html_url ?? pr.url ?? null;
    }

    console.warn(`[bob-gw] no PR method for ${host}; pushed ${head} (open PR manually)`);
    return null;
  }

  /** Parse a git remote (SSH or HTTPS) into host/owner/repo (+ token if embedded). */
  private parseRemote(
    remoteUrl: string,
  ): { host: string; owner: string; repo: string; token?: string } | null {
    let m = remoteUrl.match(/^[^@]+@([^:]+):([^/]+)\/(.+?)(?:\.git)?$/);
    if (m) return { host: m[1]!, owner: m[2]!, repo: m[3]! };
    m = remoteUrl.match(/^https?:\/\/(?:([^:@/]+):([^@/]+)@)?([^/]+)\/([^/]+)\/(.+?)(?:\.git)?$/);
    if (m) return { host: m[3]!, owner: m[4]!, repo: m[5]!, token: m[2] };
    return null;
  }

  /** Run a command in cwd, resolving stdout (rejects on non-zero exit). */
  private run(cmd: string, args: string[], cwd: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: process.env });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
      child.on("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`${cmd}: ${err || out}`)),
      );
      child.on("error", reject);
    });
  }

  private async removeWorktree(worktree: WorktreeContext): Promise<void> {
    await this.git(worktree.repoPath, [
      "worktree",
      "remove",
      "--force",
      worktree.path,
    ]).catch(() => {});
  }

  /** Run a git command in cwd, resolving stdout or rejecting with stderr. */
  private git(cwd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
      child.on("close", (code) =>
        code === 0 ? resolve(out) : reject(new Error(`git ${args.join(" ")}: ${err || out}`)),
      );
      child.on("error", reject);
    });
  }

  /** Where a supervised run's wrapper, journal, and meta live. */
  private superviseDir(sessionId: string): string {
    return join(runnerStateDir("BOB_RUNNER_SUPERVISE_DIR", "runs"), sessionId);
  }

  /**
   * A supervised run whose loop ended but whose wrapper is STILL alive with no
   * journaled exit: the socket was lost, not the child. Deleting its dir here
   * would destroy a live run's journal and make re-adoption impossible (the
   * false-death this slice exists to prevent). Returns true → keep the dir for
   * the next adoption sweep. False (no wrapper.json, a journaled exit, or a
   * dead wrapper pid) → safe to reclaim.
   */
  private supervisedRunStillLive(dir: string): boolean {
    let pid: number | undefined;
    try {
      const info = JSON.parse(readFileSync(join(dir, "wrapper.json"), "utf8")) as { pid?: number };
      pid = info.pid;
    } catch {
      return false; // not supervised / already cleaned
    }
    if (pid === undefined) return false;
    // A journaled exit means the run genuinely ended (the wrapper may still be
    // lingering, but it is done) — reclaim is fine.
    try {
      const journal = readFileSync(join(dir, "output.jsonl"), "utf8");
      if (/"ev":"exit"/.test(journal)) return false;
    } catch {
      /* no journal yet */
    }
    // No exit line: is the wrapper process still alive?
    try {
      process.kill(pid, 0);
      return true; // alive + no exit ⇒ child still running under the wrapper
    } catch {
      return false; // wrapper is gone
    }
  }

  /** Map a persona's autonomy level to the adapter permission mode. */
  private permissionModeFor(session: ServerSessionAvailable): "prompt" | "skip" | "deny" {
    // A tool list is a limit, so it wins over the autonomy level.
    if (hasToolList(session.personaConfig)) return "deny";
    return session.personaConfig?.autonomyLevel === "full" ? "skip" : "prompt";
  }

  /** Shared adapter-event → session-event mapping (live runs and adoption). */
  private forwardAdapterEvent(
    sessionId: string,
    event: AdapterEvent,
    onChunk?: (s: string) => void,
  ): void {
    if (event.type === "stdout" || event.type === "stderr") {
      // The credit latch can only classify what it is given. runWithCli pipes
      // its streams through captureOutput; adapter runs come through here, and
      // without this they fed noteRunOutcome an empty string — so grok's
      // `"http_status": 402` was invisible, credit-state.json stayed {}, and
      // the node page kept reporting Grok "Ready" while every dispatch burned.
      this.captureOutput(sessionId, event.data);
      onChunk?.(event.data);
      this.sendEvent(sessionId, "output_chunk", "agent", {
        data: event.data,
        stream: event.type,
      });
    } else if (event.type === "thought") {
      this.sendEvent(sessionId, "thought", "agent", {
        text: event.thought?.text ?? event.data,
      });
    } else if (event.type === "tool_call" || event.type === "tool_result") {
      this.sendEvent(sessionId, "tool_call", "agent", {
        phase: event.type === "tool_call" ? "start" : "end",
        ...event.tool,
      });
    } else if (event.type === "permission_request") {
      // The wedge's marquee moment: the run pauses, the phone learns why.
      this.sendEvent(sessionId, "permission_request", "agent", {
        requestId: event.permission?.requestId,
        toolName: event.permission?.toolName,
        input: event.permission?.input,
      });
      this.sendStatus(sessionId, "blocked", {
        reason: "permission",
        requestId: event.permission?.requestId,
        toolName: event.permission?.toolName,
      });
    }
  }

  private runWithT3(
    session: ServerSessionAvailable,
    workDir: string,
    prompt: string,
    onChunk: (text: string) => void,
    worktree: WorktreeContext | null,
  ): Promise<void> {
    if (session.personaConfig?.allowedTools?.length) {
      throw new Error("T3 handoff cannot enforce this persona's tool allowlist");
    }
    const sessionId = session.sessionId;
    const proc = spawnSupervised(this.superviseDir(sessionId), {
      sessionId, session: session as unknown as Record<string, unknown>,
      worktree, startedAt: new Date().toISOString(), runtime: "t3",
    }, process.execPath, ["--import", createRequire(import.meta.url).resolve("tsx"), fileURLToPath(new URL("./t3-bridge.ts", import.meta.url))], {
      cwd: workDir,
      env: { ...process.env,
        BOB_T3_CONFIG: JSON.stringify(this.config.t3),
        BOB_T3_TASK: JSON.stringify({
          sessionId,
          providerInstanceId: this.config.t3?.modelInstanceId ?? ({ claude: "claudeAgent", codex: "codex", grok: "grok" } as Record<string,string>)[session.agentType || "claude"],
          model: session.personaConfig?.model,
          sourceSystem: dispatchSourceSystem(session.personaConfig?.metadata),
          title: session.title || session.identifier || "Bob task",
          repoPath: worktree?.repoPath ?? workDir, worktreePath: workDir,
          branch: worktree?.branch ?? session.branch,
          prompt: [this.buildSystemPrompt(session), prompt].filter(Boolean).join("\n\n"),
          runtimeMode: this.permissionModeFor(session) === "skip" ? "full-access" : "approval-required",
        }),
      },
    });
    this.supervisedSessions.add(sessionId);
    const pump = this.makeAdoptionPump(sessionId);
    const write = (text: string) => void proc.stdin!.write(text);
    this.sessionHandles.set(sessionId, {
      write: text => { write(JSON.stringify({ type: "user", message: { content: text } }) + "\n"); return true; },
      // Keep the bridge alive until T3 acknowledges the interruption.
      kill: () => write(JSON.stringify({ type: "stop" }) + "\n"),
      respondPermission: (id, behavior, message) => pump.respond(id, behavior, message, write),
    });
    return new Promise((resolve, reject) => {
      for (const stream of ["stdout", "stderr"] as const) {
        proc[stream]!.on("data", (data: Buffer) => {
          const text = data.toString();
          onChunk(text);
          pump.feed(text, stream, false);
        });
      }
      proc.on("error", reject);
      proc.on("close", code => code === 0 ? resolve() : reject(new Error(`T3 bridge exited with code ${code}`)));
    });
  }

  private async runWithAdapter(
    session: ServerSessionAvailable,
    adapter: AgentAdapter,
    workDir: string,
    prompt: string,
    onChunk?: (s: string) => void,
    worktree?: WorktreeContext | null,
  ): Promise<void> {
    const systemPrompt = this.buildSystemPrompt(session);
    const persona = session.personaConfig;
    const command = adapter.buildCommand({
      prompt,
      workspaceRoot: workDir,
      systemPrompt,
      model: persona?.model,
      allowedTools: persona?.allowedTools,
      permissionMode: this.permissionModeFor(session),
    });

    // Supervised execution: the agent runs under a detached wrapper that
    // survives runner restarts, so a blocked run waiting on an approval
    // outlives a deploy. The adapter is unaware — it just gets a spawn.
    const runDir = this.superviseDir(session.sessionId);
    const meta: RunMeta = {
      sessionId: session.sessionId,
      session: session as unknown as Record<string, unknown>,
      worktree: worktree ?? null,
      startedAt: new Date().toISOString(),
    };

    this.supervisedSessions.add(session.sessionId);
    const { exitCode } = await adapter.execute(
      command,
      (event: AdapterEvent) => this.forwardAdapterEvent(session.sessionId, event, onChunk),
      {
        ...(hasToolList(persona) ? { environment: toolListEnvironment(process.env) } : {}),
        onSpawn: (handle) => this.sessionHandles.set(session.sessionId, handle),
        spawnImpl: (binary, args, opts) =>
          spawnSupervised(runDir, meta, binary, args, opts),
      },
    );

    // Before the throw: a non-zero exit is exactly the case the credit latch
    // needs to see, and throwing first would skip it.
    this.finishRunOutcome(session.sessionId, session.agentType, exitCode);

    if (exitCode !== 0 && !this.stopRequested.has(session.sessionId)) {
      throw new Error(`Agent exited with code ${exitCode}`);
    }
  }

  private runWithCli(
    session: ServerSessionAvailable,
    workDir: string,
    prompt: string,
    onChunk?: (s: string) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const { command, args } = buildCliCommand(session.agentType || "claude", prompt, session);
      console.log(`[bob-gw] Spawning: ${command} ${args.join(" ").slice(0, 80)}...`);

      // Give the agent a working toolchain PATH. The runner service itself runs
      // on the system Node (currently 20), but the fleet's pnpm (10.x) fails on
      // Node 20 with ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING — so review/repair
      // agents couldn't run `pnpm typecheck/lint/test` to verify their fixes,
      // gutting repair effectiveness. Prepend a Node-22 bin (set via
      // BOB_AGENT_PATH_PREPEND, e.g. ~/.nvm/versions/node/v22.x/bin) so the
      // agent's pnpm/node resolve to 22. No-op when the var is unset.
      const childEnv: NodeJS.ProcessEnv = {
        ...(hasToolList(session.personaConfig)
          ? { ...toolListEnvironment(process.env), NODE_ENV: process.env.NODE_ENV }
          : process.env),
        CI: "true",
        TERM: "dumb",
      };
      const pathPrepend = process.env.BOB_AGENT_PATH_PREPEND;
      if (pathPrepend) {
        childEnv.PATH = `${pathPrepend}:${process.env.PATH ?? ""}`;
      }

      const child = spawn(command, args, {
        cwd: workDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });

      this.activeSessions.set(session.sessionId, child);
      // CLI-spawned agents (codex/cursor) run with stdin ignored: they can be
      // stopped but not steered.
      this.sessionHandles.set(session.sessionId, {
        write: () => false,
        kill: () => {
          child.kill("SIGTERM");
          const escalate = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          }, 5000);
          escalate.unref?.();
        },
      });

      child.stdout?.on("data", (data: Buffer) => {
        this.captureOutput(session.sessionId, data.toString());
        onChunk?.(data.toString());
        this.sendEvent(session.sessionId, "output_chunk", "agent", {
          data: data.toString(),
          stream: "stdout",
        });
      });

      child.stderr?.on("data", (data: Buffer) => {
        this.captureOutput(session.sessionId, data.toString());
        onChunk?.(data.toString());
        this.sendEvent(session.sessionId, "output_chunk", "agent", {
          data: data.toString(),
          stream: "stderr",
        });
      });

      child.on("close", (code) => {
        // Record before settling: rejecting first would skip the credit latch,
        // and a non-zero exit is precisely what it needs to classify.
        this.finishRunOutcome(session.sessionId, session.agentType, code);
        if (code === 0) resolve();
        else reject(new Error(`Agent exited with code ${code}`));
      });

      child.on("error", (err) => reject(new Error(`Failed to spawn agent: ${err.message}`)));

      const timeout = setTimeout(() => {
        child.kill("SIGTERM");
        setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 5000);
      }, 30 * 60 * 1000);

      child.on("close", () => clearTimeout(timeout));
    });
  }

  private buildSystemPrompt(session: ServerSessionAvailable): string | undefined {
    const persona = session.personaConfig;
    if (!persona?.systemPrompt && !persona?.autonomyLevel) return undefined;
    let sp = persona?.systemPrompt ?? "";
    if (persona?.autonomyLevel) {
      sp += `\n\nAutonomy level: ${persona.autonomyLevel}. Operate within this level.`;
    }
    return sp.trim() || undefined;
  }

  private buildPrompt(session: ServerSessionAvailable): string {
    const parts: string[] = [];
    if (session.identifier && session.title) {
      parts.push(`Task: ${session.identifier} - ${session.title}`);
    } else if (session.title) {
      parts.push(`Task: ${session.title}`);
    }
    if (session.description) parts.push(`\nDescription:\n${session.description}`);
    if (session.branch) parts.push(`\nWork on branch: ${session.branch}`);
    const trailer = commitTrailerInstruction(session);
    if (trailer) parts.push(trailer);
    parts.push(
      "\nVerification: run ./.bob/bin/bob-check after each meaningful change and before finishing. " +
        "It auto-detects this repo's typecheck/lint/test/e2e/build (package.json scripts, justfile, Makefile, forge-ci.toml) " +
        "and streams per-test progress to the operator — prefer it over ad-hoc test commands. " +
        "You may pass phases to narrow it, e.g. `./.bob/bin/bob-check test`.",
    );

    const bizpulse = session.personaConfig?.metadata?.bizpulse as
      | { startupSlug?: string }
      | undefined;
    if (bizpulse?.startupSlug) {
      parts.push(`\nYou are operating on startup: ${bizpulse.startupSlug}`);
    }

    if (session.planningContext?.launchContext) {
      const lc = session.planningContext.launchContext;
      parts.push(`\nPlanning intent: ${lc.intent}`);
      if (lc.notes) parts.push(`\nBrief: ${lc.notes}`);
      if (lc.workItem) {
        parts.push(`\nWork item: ${lc.workItem.identifier} - ${lc.workItem.title} (${lc.workItem.kind})`);
      }
    }

    if (session.sessionType === "planning") {
      parts.push(`\n\n${PLANNING_DRAFT_INSTRUCTION}`);
    } else {
      parts.push("\n\nImplement this task. Create a commit when done.");
    }
    return parts.join("\n");
  }

  private resolveWorkDir(session: ServerSessionAvailable): string {
    if (session.workingDirectory && existsSync(session.workingDirectory)) {
      return session.workingDirectory;
    }
    return this.config.devDir;
  }

  private sendEvent(sessionId: string, eventType: string, direction: string, payload: Record<string, unknown>): void {
    this.sendDurable(sessionId, { type: "session_event", sessionId, eventType, direction, payload });
  }

  /**
   * Append one digest-only `agent_run` record to the Skillfleet workflow
   * journal. `source: "bob"` — this is the gateway path, so the work was
   * claimed from Bob, not OODA; the collector validates source per adapter
   * and silently drops records whose source does not match its expectation.
   *
   * Naturally dark: the emitter resolves its journal path from
   * `SKILLFLEET_WORKFLOW_JOURNAL` (or the bob-specific override) and returns
   * `disabled` when neither is set, so this is a no-op until someone opts in.
   * Failure-isolated inside the emitter — a journal problem never reaches the
   * run.
   */
  private async recordSkillfleetRun(
    session: ServerSessionAvailable,
    status: "success" | "failure",
    durationMs: number,
  ): Promise<void> {
    await emitSkillfleetWorkflowEvent({
      source: "bob",
      identity: `${session.sessionId}:terminal`,
      observedAt: new Date().toISOString(),
      sessionId: session.sessionId,
      // Digested by the emitter before it reaches disk, so the work-item key
      // never lands in the journal in clear text.
      projectId: session.identifier ?? null,
      provenanceQuality: "direct",
      kind: "agent_run",
      payload: {
        runtime: normalizeSkillfleetRuntime(session.agentType),
        status,
        durationMs,
        turnCount: 1,
      },
    });
  }

  private async reportToBizPulse(
    session: ServerSessionAvailable,
    status: "completed" | "failed",
    durationMs: number,
  ): Promise<void> {
    const bizpulse = session.personaConfig?.metadata?.bizpulse as
      | { apiUrl?: string; agentSlug?: string; startupSlug?: string }
      | undefined;
    if (!bizpulse?.apiUrl || !bizpulse?.agentSlug) return;

    try {
      await fetch(`${bizpulse.apiUrl}/api/agent/report-session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.PULSE_API_KEY ?? ""}`,
        },
        body: JSON.stringify({
          agentSlug: bizpulse.agentSlug,
          externalSessionId: session.sessionId,
          startupSlug: bizpulse.startupSlug ?? null,
          title: session.title ?? null,
          status,
          durationMs,
        }),
      });
      console.log(`[bob-gw] BizPulse report sent for session ${session.sessionId}`);
    } catch (err) {
      console.warn(`[bob-gw] BizPulse report failed:`, err instanceof Error ? err.message : err);
    }
  }

  /**
   * Read-back for an OODA-dispatched run (Phase 5 M2). If the session carries an
   * ooda callback (personaConfig.metadata.ooda, set by publicApi.dispatchExecution),
   * POST the outcome so it can land in the originating thread. Naturally dark:
   * oodaCallbackFrom returns null for every non-OODA session, so this no-ops
   * until Phase 5 M1 dispatch is enabled. Best-effort, mirrors reportToBizPulse.
   */
  private async reportOodaOutcome(
    session: ServerSessionAvailable,
    status: "completed" | "failed",
    outcome?: { pullRequestUrl?: string | null; branch?: string | null },
  ): Promise<void> {
    const correlation = oodaCorrelationFrom(session);
    if (!correlation || !this.config.onBobOutcome) return;
    try {
      await this.config.onBobOutcome(correlation, {
        sessionId: session.sessionId,
        status,
        title: session.title ?? null,
        pullRequestUrl: outcome?.pullRequestUrl ?? null,
        branch: outcome?.branch ?? null,
      });
      console.log(`[bob-gw] OODA outcome reported for session ${session.sessionId}`);
    } catch (err) {
      console.warn(`[bob-gw] OODA read-back failed:`, err instanceof Error ? err.message : err);
    }
  }

  private gitCheckoutBranch(workDir: string, branch: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn("git", ["checkout", "-B", branch], { cwd: workDir, stdio: "pipe" });
      let stderr = "";
      child.stderr?.on("data", (d) => { stderr += d.toString(); });
      child.on("close", (code) => { if (code === 0) resolve(); else reject(new Error(stderr)); });
      child.on("error", reject);
    });
  }
}
