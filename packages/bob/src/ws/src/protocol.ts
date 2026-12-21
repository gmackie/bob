// Shared WebSocket protocol types for client and server.
// This is the single source of truth — both gateway and clients import from here.

import type { BobSessionUsageWire, BudgetMeterWire, BudgetQuotaSampleWire, BudgetSessionLinkWire, UsageBucketWire } from "./budget-meters";
import type { ProxyManageAction, ProxyManageData, ProxyManageParams } from "./proxy-manage";

export type SessionStatus =
  | "provisioning"
  | "starting"
  | "running"
  // Paused on a human decision (permission request / re-auth).
  | "blocked"
  | "idle"
  | "stopping"
  | "stopped"
  | "completed"
  | "failed"
  | "error"
  | "interrupted"
  // Lease expired: contact lost, process fate unknown (never implies failure).
  | "host_unknown";
export type DeviceType = "web" | "ios" | "android" | "desktop" | "daemon" | "other";
export type EventDirection = "client" | "agent" | "system";
export type SessionEventType =
  | "output_chunk"
  | "message_final"
  // Parsed task list from a planning agent. The gateway writes plan drafts from it.
  | "planning_drafts"
  | "input"
  | "tool_call"
  | "tool_result"
  // Agent reasoning summaries (ACP adapters emit these; renderers may show or fold them).
  | "thought"
  // Batched worktree file activity from the runner's fs.watch (cockpit file heat / diff stats).
  | "file_changes"
  // Structured bob-check progress (phase/status/counts) from the worktree shim.
  | "check"
  | "state"
  | "error"
  | "heartbeat"
  // Lifecycle events (exempt from runner buffer eviction + DB retention):
  | "permission_request"
  | "permission_resolved"
  | "status_change"
  // Marks a span of output events evicted from the runner's partition buffer.
  | "gap_marker";

export interface ProviderCapabilityWire {
  approval?: boolean;
  followUp?: boolean;
  resume?: boolean;
  cancel?: boolean;
  structuredUsage?: boolean;
  providerAllowance?: boolean;
  providerResetAt?: boolean;
  directCost?: boolean;
  modelIdentity?: boolean;
}

export interface ProviderHealthWire {
  provider: "claude" | "codex" | "grok" | "cursor-agent";
  command: string;
  installed: boolean;
  authenticated: boolean;
  version?: string;
  /**
   * Latched from real run outcomes, because the probe is only an estimate:
   * `no_credit` = authenticated but out of balance; `rate_limited` = a quota
   * or rate cap (claude's weekly limit blocks dispatch just as hard, and
   * reporting Ready through it left 20 runs failing against "healthy" agents).
   */
  status:
    | "ready"
    | "unavailable"
    | "unauthenticated"
    | "degraded"
    | "no_credit"
    | "rate_limited"
    /** CLI installed, accounts fine, inference proxy unreachable. */
    | "proxy_unreachable";
  /** Source of the estimate. Absent from daemons that predate the proxy; readers treat it as "host". */
  via?: "proxy" | "host";
  capabilities: ProviderCapabilityWire;
  checkedAt: string;
  error?: string;
  /** Provider's own wording, redacted. Drives "top up" vs "sign in". */
  detail?: string;
}

/**
 * One subscription account held by the inference proxy. Redacted at the
 * source: `label` is the masked email or the file id, never the address.
 */
export interface ProxyAccountWire {
  id: string;
  /** Bob provider id; proxy names are normalised (xai → grok, openai → codex). */
  provider: "claude" | "codex" | "grok" | "kimi" | "gemini" | (string & {});
  label: string;
  status: "ready" | "cooldown" | "disabled" | "error";
  /** When a cooldown lifts; present only while status is "cooldown". */
  cooldownUntil?: string;
  cooldownReason?: string;
  /** The proxy's own wording for an error, already redacted. */
  detail?: string;
  lastRefreshAt?: string;
  requests24h: { success: number; failed: number };
  /**
   * Handles the proxy's management API addresses an account by (file name,
   * auth_index). Needed to refresh, enable or disable it; neither is a secret.
   */
  ref?: { name?: string; authIndex?: string };
  /**
   * Subscription utilization from the provider's own rate-limit headers, as the
   * proxy last saw them (BOB-76). Absent when the proxy captured none.
   */
  meters?: BudgetMeterWire[];
  /** The same, per model, where the provider meters models separately. */
  modelMeters?: Record<string, BudgetMeterWire[]>;
  /**
   * The proxy's request buckets as it keeps them (10-minute buckets, about the
   * last three hours), oldest first. `requests24h` sums the same series.
   */
  recentRequests?: ProxyRequestBucketWire[];
  /** Counters since the proxy last loaded this credential. */
  totals?: { success: number; failed: number };
  /** Every unexpired cooldown, credential-wide or per model; `cooldownUntil` is the latest of them. */
  cooldowns?: ProxyCooldownWire[];
  /** Token lifecycle. Times only: no token, refresh token or cookie ever reaches the wire. */
  token?: ProxyTokenStateWire;
  /** Subscription facts the proxy read from the provider (plan, tier, subscription dates). */
  plan?: ProxyPlanWire;
  /** Routing fields: what the proxy uses to pick this account (contract §3). */
  routing?: ProxyRoutingFieldsWire;
  /** Requests this account is serving right now; newer proxies only. */
  inFlight?: number;
}

export interface ProxyRequestBucketWire {
  /** Start of the bucket. */
  at: string;
  success: number;
  failed: number;
}

export interface ProxyCooldownWire {
  /** "credential" (the whole account) or "model". */
  scope: string;
  model?: string;
  reason?: string;
  retryAt: string;
  backoffLevel?: number;
  /** The upstream HTTP status that started it (429, 503, …). */
  httpStatus?: number;
}

export interface ProxyTokenStateWire {
  expiresAt?: string;
  nextRefreshAt?: string;
  /** The proxy's renewal state (e.g. healthy, renewing, failed). */
  renewalState?: string;
  recoveryStage?: string;
  requiresSignIn?: boolean;
  quotaBlocked?: boolean;
  /** The last refresh failure; `message` is redacted on the runner. */
  refreshError?: { code?: string; httpStatus?: number; message?: string };
  inferenceVerifiedAt?: string;
  renewalVerifiedAt?: string;
}

export interface ProxyPlanWire {
  /** Codex: the ChatGPT plan type (plus, pro, team, …). */
  planType?: string;
  /** Claude: organization type and rate-limit tier from the profile. */
  organizationType?: string;
  rateLimitTier?: string;
  accountType?: string;
  subscriptionActiveStart?: string;
  subscriptionActiveUntil?: string;
}

export interface ProxyRoutingFieldsWire {
  priority?: number;
  weight?: number;
  note?: string;
  prefix?: string | null;
  excludedModels?: string[];
  disableCooling?: boolean;
  /** Whether a per-account proxy URL is set; never the URL. */
  proxyUrlSet?: boolean;
  /** Names of custom headers; never their values. */
  headerNames?: string[];
  /** Client pools that list this account (contract §1). */
  clientPools?: string[];
}

export interface ProxyUsageWire {
  total: { success: number; failed: number };
  byProvider: Record<string, { success: number; failed: number }>;
}

/**
 * The inference proxy as seen from a runner host. Absent from hosts that are
 * not routed through a proxy, and from daemons that predate it; the UI must
 * treat `undefined` as "not configured", never as "down".
 */
export interface ProxySnapshotWire {
  /** Origin only (scheme + host + port); never a path, never a key. */
  origin: string;
  reachable: boolean;
  /** The proxy's own build version, from its management responses. */
  version?: string;
  /** The newest CLIProxyAPI release the proxy knows of; checked a few times a day. */
  latestVersion?: string;
  latencyMs?: number;
  checkedAt: string;
  /** Model ids the proxy serves, per Bob provider, from `/v1/models`. */
  models?: Record<string, string[]>;
  /** Requests the proxy is serving right now. Counts only; newer proxies only. */
  inFlight?: { total: number; byProvider: Record<string, number>; oldestStartedAt?: string };
  /** Present when the management API answered; absent when only /v1/models did. */
  accounts?: ProxyAccountWire[];
  usage?: ProxyUsageWire;
  /** Why accounts are absent: no management key configured, or the call failed. */
  managementError?: string;
  /**
   * SHA-256 fingerprints (lowercase hex) of the proxy client keys this host
   * knows to be Bob's own, by caller: `bob` for agent runs, `server` for
   * server-side inference. Never the keys. Pools name callers by these.
   */
  callers?: { bob: string[]; server: string[] };
  /**
   * Bob's client pools on the proxy, summarised for the pool alerts
   * (2026-12-20 plan, Phase 5): which caller each serves and the account
   * indexes it lists per Bob provider. Pools for other keys are left out, and
   * neither fingerprints nor keys appear. Absent when the pools could not be
   * read, and from runners that predate it.
   */
  pools?: ProxyPoolSummaryWire[];
}

export interface ProxyPoolSummaryWire {
  caller: "bob" | "server" | "everyone";
  fallback: "any" | "deny";
  /** Listed providers only, by Bob provider id; a provider not listed is unrestricted. */
  providers: Record<string, string[]>;
}

export interface HostSnapshotWire {
  schemaVersion: 1;
  hostId: string;
  daemonVersion: string;
  queueDepth: number;
  checkedAt: string;
  providers: ProviderHealthWire[];
  /** The inference proxy this host routes through, when it does. */
  proxy?: ProxySnapshotWire;
  /**
   * Whether the host's standalone task runner process is up, as systemd
   * reports it. Absent from daemons that predate dispatch control, which is
   * why the UI must treat `undefined` as "unknown" rather than "stopped".
   */
  dispatchRunning?: boolean;
}

// ---------------------------------------------------------------------------
// Client → Server messages
// ---------------------------------------------------------------------------

export interface ClientHello {
  type: "hello";
  clientId: string;
  deviceType: DeviceType;
  token: string;
  lastGlobalSeenAt?: string;
  /** Required when deviceType === "daemon" */
  workspaceId?: string;
  /** Daemon identity for the runner lease (e.g. "hetzner-bob"). */
  hostId?: string;
  /** Changes on every daemon restart — distinguishes restart from reconnect. */
  connectorInstanceId?: string;
  daemonVersion?: string;
  hostSnapshot?: HostSnapshotWire;
}

export interface ClientSubscribe {
  type: "subscribe";
  sessionId: string;
  lastAckSeq: number;
  /** When true, skip auto-starting the agent — observe only (mission control) */
  observe?: boolean;
}

export interface ClientUnsubscribe {
  type: "unsubscribe";
  sessionId: string;
}

export interface ClientInput {
  type: "input";
  sessionId: string;
  clientInputId: string;
  data: string;
}

export interface ClientAck {
  type: "ack";
  sessionId: string;
  seq: number;
}

/**
 * Browser resolves a pending permission_request on a blocked run.
 * clientInputId is the idempotency key for delivery; the daemon additionally
 * dedups on requestId (a request resolves exactly once).
 */
export interface ClientApprove {
  type: "approve";
  sessionId: string;
  requestId: string;
  decision: "allow" | "deny";
  message?: string;
  clientInputId: string;
}

export interface ClientPing {
  type: "ping";
  ts: string;
  hostSnapshot?: HostSnapshotWire;
}

/**
 * Daemon → gateway: token-ledger running totals from the inference proxy's
 * usage queue (BOB-76). Absolute values, so the gateway upserts and a resend
 * is harmless. Carries no keys, addresses or interactive session ids.
 */
export interface ClientBudgetUsage {
  type: "budget_usage";
  buckets: UsageBucketWire[];
  sessions: BobSessionUsageWire[];
  /** Agent CLI session id → Bob run session, for per-run and per-item cost. */
  links?: BudgetSessionLinkWire[];
}

/**
 * Quota readings from the proxy host's poller, imported by the runner's quota
 * sync every few minutes (idle accounts included). Stored as meter samples
 * with source = poller; a resend is harmless.
 */
export interface ClientBudgetQuota {
  type: "budget_quota";
  samples: BudgetQuotaSampleWire[];
}

/**
 * Explicit foreground run-screen view. Audited as observe.run_view — the
 * measurement instrument for the unattended-trust "not watching" proxy.
 */
export interface ClientRunView {
  type: "run_view";
  sessionId: string;
}

export interface ClientCreateSession {
  type: "create_session";
  sessionId?: string;
  worktreeId?: string;
  repositoryId?: string;
  workingDirectory: string;
  agentType: string;
  title?: string;
  cookieDomains?: string[];
}

export interface ClientStopSession {
  type: "stop_session";
  sessionId: string;
}

/** Daemon announces it has accepted a session_available nudge */
export interface ClientSessionClaimed {
  type: "session_claimed";
  sessionId: string;
}

/** Daemon reports an event from the running agent */
export interface ClientSessionEvent {
  type: "session_event";
  sessionId: string;
  eventType: SessionEventType;
  direction: EventDirection;
  payload: Record<string, unknown>;
  /**
   * Runner-assigned monotonic per-session send sequence (envelope protocol).
   * When present, the gateway persists transactionally BEFORE acking with
   * event_ack, and dedups redelivery on (sessionId, sendSeq). Absent on
   * legacy daemons — those frames take the fire-and-forget path.
   */
  sendSeq?: number;
}

/** Daemon reports a session lifecycle change */
export interface ClientSessionStatus {
  type: "session_status";
  sessionId: string;
  status: SessionStatus;
  /** Same envelope semantics as ClientSessionEvent.sendSeq. */
  sendSeq?: number;
  /** Structured context for the status (error details, PR url, reason). */
  summary?: Record<string, unknown>;
}

export interface ClientSubscribeWorkspace {
  type: "subscribe_workspace";
  statusFilter?: SessionStatus[];
  workspaceId?: string;
}

export interface ClientUnsubscribeWorkspace {
  type: "unsubscribe_workspace";
}

/** Browser reports presence/focus within a planning session (BOB-14). */
export interface ClientPresenceUpdate {
  type: "presence_update";
  sessionId: string;
  focus?: "chat" | "artifact" | "drafts" | "agent" | null;
  artifactId?: string | null;
  /** Optional caret offset when editing a shared artifact */
  cursor?: number | null;
  displayName?: string;
  imageUrl?: string | null;
}

/** Browser sends human collab chat (persisted server-side when sent via tRPC;
 *  this WS path is for low-latency fan-out after persist or optimistic send). */
export interface ClientCollabChat {
  type: "collab_chat";
  sessionId: string;
  clientMessageId: string;
  body: string;
  displayName?: string;
  imageUrl?: string | null;
}

// ---------------------------------------------------------------------------
// Server → Client messages
// ---------------------------------------------------------------------------

export interface ServerHelloOk {
  type: "hello_ok";
  gatewayTime: string;
  heartbeatIntervalMs: number;
  userId: string;
}

export interface ServerSubscribed {
  type: "subscribed";
  sessionId: string;
  currentState: SessionStatus;
  latestSeq: number;
}

export interface ServerUnsubscribed {
  type: "unsubscribed";
  sessionId: string;
}

export interface ServerInputAck {
  type: "input_ack";
  sessionId: string;
  clientInputId: string;
  acceptedSeq: number;
}

export interface ServerEvent {
  type: "event";
  sessionId: string;
  seq: number;
  eventType: SessionEventType;
  direction: EventDirection;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ServerPong {
  type: "pong";
  ts: string;
}

export interface ServerError {
  type: "error";
  code: string;
  message: string;
  sessionId?: string;
  retryable: boolean;
}

export interface ServerSessionCreated {
  type: "session_created";
  sessionId: string;
  status: SessionStatus;
}

export interface ServerSessionStopped {
  type: "session_stopped";
  sessionId: string;
}

/** Gateway tells a daemon to terminate a running session (user-requested stop) */
export interface ServerSessionStop {
  type: "session_stop";
  sessionId: string;
}

export interface WorkspaceSessionInfo {
  sessionId: string;
  status: SessionStatus;
  title?: string;
  agentType: string;
  sessionType?: string | null;
  lastActivityAt: string;
  workItemId?: string | null;
  workItemIdentifier?: string | null;
  draftCount?: number | null;
  producedTaskCount?: number | null;
}

export interface ServerWorkspaceSnapshot {
  type: "workspace_snapshot";
  sessions: WorkspaceSessionInfo[];
}

export interface ServerSessionStatusChanged {
  type: "session_status_changed";
  sessionId: string;
  status: SessionStatus;
  title?: string;
  agentType?: string;
  sessionType?: string | null;
  workItemId?: string | null;
  workItemIdentifier?: string | null;
  draftCount?: number | null;
  producedTaskCount?: number | null;
}

export type ServerWorkspaceInvalidationType =
  | "git_status_changed"
  | "planning_session_produced_drafts"
  | "planning_session_produced_tasks"
  | "planning_artifact_updated"
  | "planning_collab_message"
  | "project_sync_changed"
  | "provider_capacity_changed"
  | "provider_limit_changed"
  | "queue_order_changed"
  | "session_event_appended"
  | "task_priority_changed"
  | "task_status_changed"
  | "work_item_dispatched"
  // An external pipeline (ForgeGraph CI build / changeset / deploy / alert)
  // changed; payload = { source, type, data }. Bridged by the gateway from
  // ForgeGraph's SSE feed so the cockpit refetches instead of waiting for a poll.
  | "external_pipeline_changed";

export interface ServerWorkspaceInvalidation {
  type: ServerWorkspaceInvalidationType;
  workspaceId?: string;
  entityId?: string;
  createdAt?: string;
  payload?: Record<string, unknown>;
}

export interface PlanningLaunchContext {
  intent: "shape" | "breakdown";
  notes: string;
  workItem?: {
    id: string;
    identifier: string;
    title: string;
    kind: string;
  };
  selectedRepoSources: Array<{
    id: string;
    label: string;
    path: string;
    detail: string;
  }>;
  attachedFiles: Array<{
    name: string;
    sizeLabel: string;
    content?: string;
  }>;
}

export interface PlanningContext {
  workspaceId: string;
  projectId: string;
  projectName: string;
  launchContext?: PlanningLaunchContext;
}

/** Gateway nudges a daemon that a new session is pending */
export interface ServerSessionAvailable {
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
  planningContext?: PlanningContext;
  /** Execution context — gives the agent enough info to start working */
  description?: string;
  identifier?: string;
  branch?: string;
  /** Persona-based session config */
  personaId?: string;
  personaConfig?: {
    model?: string;
    systemPrompt?: string;
    allowedTools?: string[];
    autonomyLevel?: string;
    metadata?: Record<string, unknown>;
  };
}

/** Gateway tells the browser it exceeded the replay window */
export interface ServerReplayTruncated {
  type: "replay_truncated";
  sessionId: string;
  oldestAvailableSeq: number;
}

/**
 * Gateway acknowledges durable persistence of a daemon envelope frame.
 * Acks are emitted in processing order (the relay serializes per-connection
 * handling), so ack(n) implies every earlier send-seq was persisted too —
 * the daemon truncates its disk journal through n.
 */
export interface ServerEventAck {
  type: "event_ack";
  sessionId: string;
  sendSeq: number;
}

export interface ServerHostSnapshot {
  type: "host_snapshot";
  workspaceId: string;
  snapshot: HostSnapshotWire;
}

// ---------------------------------------------------------------------------
// Browser-driven agent re-authentication.
//
// Before this existed, a dead credential could only be fixed by SSHing to the
// host and running a login script by hand, so outages lasted as long as nobody
// happened to be at a terminal — the 2026-08-29 one ran eight days.
//
// The daemon already runs as the user that owns the credential files, so it
// spawns the vendor CLI and the CLI writes its own credentials. Bob relays a
// URL out and a short-lived code back; it never holds a token.
// ---------------------------------------------------------------------------

export type AgentAuthProvider = "claude" | "codex" | "grok" | "cursor-agent";

/** Server → daemon: begin an interactive login. */
export interface ServerAgentAuthStart {
  type: "agent_auth_start";
  requestId: string;
  provider: AgentAuthProvider;
}

/** Server → daemon: the operator's pasted code, for the CLI's stdin. */
export interface ServerAgentAuthInput {
  type: "agent_auth_input";
  requestId: string;
  value: string;
}

/** Server → daemon: abandon a pending login. */
export interface ServerAgentAuthCancel {
  type: "agent_auth_cancel";
  requestId: string;
}

/** Server → UI: relayed from the daemon. */
export interface ServerAgentAuthPrompt {
  type: "agent_auth_prompt";
  workspaceId: string;
  requestId: string;
  provider: AgentAuthProvider;
  /** `raw` means no matcher fired — show `tail` so the operator is never stuck. */
  kind: "url" | "await_code" | "raw";
  url?: string;
  /**
   * A code the operator must READ and enter in their browser — codex prints one
   * separately, grok embeds it in the URL. Distinct from the code they paste
   * back to us. Without it those flows cannot be completed.
   */
  code?: string;
  instructions: string;
  tail?: string;
}

/** Server → UI: relayed from the daemon. */
export interface ServerAgentAuthResult {
  type: "agent_auth_result";
  workspaceId: string;
  requestId: string;
  provider: AgentAuthProvider;
  ok: boolean;
  status: "authenticated" | "failed" | "expired" | "cancelled";
  detail?: string;
}

/** Daemon → server: a prompt for the operator. Never carries a token. */
export interface ClientAgentAuthPrompt {
  type: "agent_auth_prompt";
  requestId: string;
  provider: AgentAuthProvider;
  kind: "url" | "await_code" | "raw";
  url?: string;
  /**
   * A code the operator must READ and enter in their browser — codex prints one
   * separately, grok embeds it in the URL. Distinct from the code they paste
   * back to us. Without it those flows cannot be completed.
   */
  code?: string;
  instructions: string;
  tail?: string;
}

/** Daemon → server: terminal outcome of a login. */
export interface ClientAgentAuthResult {
  type: "agent_auth_result";
  requestId: string;
  provider: AgentAuthProvider;
  ok: boolean;
  status: "authenticated" | "failed" | "expired" | "cancelled";
  detail?: string;
}

// ---------------------------------------------------------------------------
// Dispatch control.
//
// The circuit breaker keeps a *running* task runner from claiming work against
// dead agents and lifts itself once one is healthy. A runner stopped at the
// systemd level is a different problem: bob-task-runner polls Linear directly
// and holds no connection to Bob, so nothing in the UI could reach it and
// "SSH in and run systemctl" was the only way back.
//
// ooda-runner holds the gateway socket on the same host, so it relays the
// control. The unit it may touch is a constant in the daemon, never a field
// here — a unit name on the wire would make a forged frame root-level command
// execution.
// ---------------------------------------------------------------------------

export type DispatchAction = "start" | "stop";

/** Server → daemon: start or stop the host's task runner. */
export interface ServerDispatchControl {
  type: "dispatch_control";
  requestId: string;
  action: DispatchAction;
}

/** Daemon → server: the runner's state after an action, as systemd reports it. */
export interface ClientDispatchState {
  type: "dispatch_state";
  requestId: string;
  ok: boolean;
  running: boolean;
  detail?: string;
}

/** Server → UI: relayed from the daemon. */
export interface ServerDispatchState {
  type: "dispatch_state";
  workspaceId: string;
  requestId: string;
  ok: boolean;
  running: boolean;
  detail?: string;
}

/**
 * Account actions on the inference proxy. `verify` asks the proxy to prove the
 * account can still serve; `reset_cooldown` clears the proxy's own routing
 * cooldown (it does not lift a provider's quota); `remove` deletes the
 * account's credential from the proxy.
 */
export type ProxyControlAction =
  | "refresh"
  | "enable"
  | "disable"
  | "test"
  | "verify"
  | "reset_cooldown"
  | "remove";
/**
 * Server → daemon: act on the inference proxy. The daemon holds the proxy's
 * management key; the server never does. `accountId` is the ProxyAccountWire
 * id from the last heartbeat and is required for everything but "test".
 */
export interface ServerProxyControl {
  type: "proxy_control";
  requestId: string;
  action: ProxyControlAction;
  accountId?: string;
}

/** The steps of signing an account in to the proxy (OAuth or device code). */
export type ProxySignInStep = "start" | "status" | "complete" | "cancel";
/**
 * Server → daemon: sign an account in to the inference proxy.
 *
 * Unlike proxy_control, the answer is not broadcast: `start` returns the
 * provider's sign-in URL, which is for the person who asked and nobody else.
 * The gateway hands the daemon's answer back to the one HTTP request that
 * asked for it.
 */
export interface ServerProxySignIn {
  type: "proxy_sign_in";
  requestId: string;
  step: ProxySignInStep;
  /** start: the Bob provider to add an account for (claude, codex, grok, kimi). */
  provider?: string;
  /** start: sign this existing account in again; the proxy checks the account matches. */
  accountId?: string;
  /** status, complete, cancel: the proxy's sign-in session id that `start` returned. */
  state?: string;
  /** complete: the address the provider's sign-in page sent the browser to. */
  redirectUrl?: string;
}
/** Where a sign-in stands, as the daemon reports it. */
export interface ProxySignInWire {
  step: ProxySignInStep;
  /** pending: waiting for the person; ok: the account is saved; error/cancelled: it is over. */
  status: "pending" | "ok" | "error" | "cancelled";
  provider?: string;
  /** The proxy's sign-in session id; pass it back for status, complete and cancel. */
  state?: string;
  /** start only: where to sign in. Delivered to the requester alone; never broadcast or stored. */
  url?: string;
  /** "device": the page asks for a code shown at `url`; otherwise a browser redirect flow. */
  flow?: "redirect" | "device";
  detail?: string;
}
/** Daemon → server: the answer to one proxy_sign_in. Never broadcast. */
export interface ClientProxySignInResult {
  type: "proxy_sign_in_result";
  requestId: string;
  ok: boolean;
  signIn?: ProxySignInWire;
  detail?: string;
}

/**
 * Server → daemon: the proxy's recent log lines. Like sign-in, the answer goes
 * back to the one request that asked and is never broadcast.
 */
export interface ServerProxyLogs {
  type: "proxy_logs";
  requestId: string;
  /** Only lines after this proxy timestamp (seconds), from a previous answer's `latest`. */
  after?: number;
  /** At most this many lines; the daemon caps it. */
  limit?: number;
}
/** Recent proxy log lines, redacted on the runner (keys, tokens, emails, addresses). */
export interface ProxyLogsWire {
  lines: string[];
  /** Pass back as `after` to read only newer lines. */
  latest?: number;
  /** How many request-error logs the proxy holds; the logs themselves stay on the proxy host. */
  errorLogCount?: number;
}
/** Daemon → server: the answer to one proxy_logs. Never broadcast. */
export interface ClientProxyLogsResult {
  type: "proxy_logs_result";
  requestId: string;
  ok: boolean;
  logs?: ProxyLogsWire;
  detail?: string;
}
/**
 * Server → daemon: manage the inference proxy beyond the account buttons
 * (routing fields, client pools, proxy-wide routing, session bindings, quota
 * and credit history, Codex reset credits). An action name and checked
 * parameters only, never a URL or a config path: the daemon maps each action to
 * its one fixed management call. Answered privately, like proxy_logs.
 */
export interface ServerProxyManage {
  type: "proxy_manage";
  requestId: string;
  action: ProxyManageAction;
  /** The ProxyAccountWire id from the last heartbeat, for account actions. */
  accountId?: string;
  params?: ProxyManageParams;
}
/** Daemon → server: the answer to one proxy_manage. Never broadcast. */
export interface ClientProxyManageResult {
  type: "proxy_manage_result";
  requestId: string;
  ok: boolean;
  detail?: string;
  /** A write was refused because the document changed since the caller read it (HTTP 412). */
  conflict?: boolean;
  /** The proxy's current ETag for the document read or written. */
  etag?: string;
  data?: ProxyManageData;
}
/** Daemon → server: what the proxy said. A fresh host snapshot follows. */
export interface ClientProxyControlResult {
  type: "proxy_control_result";
  requestId: string;
  ok: boolean;
  detail?: string;
}
/** Server → UI: relayed from the daemon. */
export interface ServerProxyControlResult {
  type: "proxy_control_result";
  workspaceId: string;
  requestId: string;
  ok: boolean;
  detail?: string;
}
export interface SessionPresenceParticipant {
  userId: string;
  clientId: string;
  displayName: string;
  imageUrl?: string | null;
  focus?: "chat" | "artifact" | "drafts" | "agent" | null;
  artifactId?: string | null;
  cursor?: number | null;
  joinedAt: string;
  lastSeenAt: string;
}

/** Full presence roster for a planning session after subscribe. */
export interface ServerPresenceSnapshot {
  type: "presence_snapshot";
  sessionId: string;
  participants: SessionPresenceParticipant[];
}

/** Incremental presence join/leave/update. */
export interface ServerPresenceChanged {
  type: "presence_changed";
  sessionId: string;
  change: "join" | "leave" | "update";
  participant: SessionPresenceParticipant;
}

/** Fan-out of human collab chat (BOB-14). */
export interface ServerCollabChatMessage {
  type: "collab_chat_message";
  sessionId: string;
  message: {
    id?: string;
    clientMessageId?: string;
    userId: string;
    displayName: string;
    imageUrl?: string | null;
    body: string;
    createdAt: string;
  };
}

/** Fan-out when a shared planning artifact is created/updated. */
export interface ServerArtifactUpdated {
  type: "artifact_updated";
  sessionId: string;
  artifactId: string;
  workItemId: string;
  contentVersion: number;
  lastEditedByUserId: string;
  title?: string | null;
  content?: string | null;
  action: "created" | "updated";
}

// ---------------------------------------------------------------------------
// Union types
// ---------------------------------------------------------------------------

export type ClientMessage =
  | ClientHello
  | ClientSubscribe
  | ClientUnsubscribe
  | ClientInput
  | ClientAck
  | ClientApprove
  | ClientPing
  | ClientRunView
  | ClientCreateSession
  | ClientStopSession
  | ClientSessionClaimed
  | ClientSessionEvent
  | ClientSessionStatus
  | ClientSubscribeWorkspace
  | ClientUnsubscribeWorkspace
  | ClientPresenceUpdate
  | ClientCollabChat
  | ClientAgentAuthPrompt
  | ClientAgentAuthResult
  | ClientDispatchState
  | ClientProxyControlResult
  | ClientProxySignInResult
  | ClientProxyLogsResult
  | ClientProxyManageResult
  | ClientBudgetUsage
  | ClientBudgetQuota;

export type ServerMessage =
  | ServerHelloOk
  | ServerSubscribed
  | ServerUnsubscribed
  | ServerInputAck
  | ServerEvent
  | ServerPong
  | ServerError
  | ServerSessionCreated
  | ServerSessionStopped
  | ServerSessionStop
  | ServerWorkspaceSnapshot
  | ServerSessionStatusChanged
  | ServerWorkspaceInvalidation
  | ServerSessionAvailable
  | ServerReplayTruncated
  | ServerEventAck
  | ServerHostSnapshot
  | ServerPresenceSnapshot
  | ServerPresenceChanged
  | ServerCollabChatMessage
  | ServerArtifactUpdated
  | ServerAgentAuthStart
  | ServerAgentAuthInput
  | ServerAgentAuthCancel
  | ServerDispatchControl
  | ServerDispatchState
  | ServerProxyControl
  | ServerProxyControlResult
  | ServerProxySignIn
  | ServerProxyLogs
  | ServerProxyManage
  | ServerAgentAuthPrompt
  | ServerAgentAuthResult;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export interface SessionEventPayload {
  outputChunk: { data: string; stream: "stdout" | "stderr" };
  messageFinal: { content: string; role: string };
  input: { data: string; clientInputId: string };
  toolCall: { toolCallId: string; name: string; arguments: string };
  toolResult: { toolCallId: string; result: string; isError: boolean };
  state: { status: SessionStatus; reason?: string };
  error: { code: string; message: string };
  heartbeat: { ts: string };
}

export function parseServerMessage(data: string): ServerMessage | null {
  try {
    const msg = JSON.parse(data) as ServerMessage;
    if (!msg || typeof msg !== "object" || !msg.type) {
      return null;
    }
    return msg;
  } catch {
    return null;
  }
}

export function encodeClientMessage(msg: ClientMessage): string {
  return JSON.stringify(msg);
}

// Server-side codec (used by the gateway)

export function parseClientMessage(data: string): ClientMessage | null {
  try {
    const msg = JSON.parse(data) as ClientMessage;
    if (!msg || typeof msg !== "object" || !msg.type) {
      return null;
    }
    return msg;
  } catch {
    return null;
  }
}

export function encodeServerMessage(msg: ServerMessage): string {
  return JSON.stringify(msg);
}

export function createError(
  code: string,
  message: string,
  sessionId?: string,
  retryable = false,
): ServerError {
  return { type: "error", code, message, sessionId, retryable };
}
