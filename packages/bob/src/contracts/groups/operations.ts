import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
  BobConflictError,
  BobForbiddenError,
  BobNotFoundError,
} from "../errors.js";
import { CockpitStatusSchema } from "../schemas/cockpit.js";
import { ArtifactRecordSchema } from "../schemas/work-item-core.js";

const error = Schema.Union([
  BobConflictError,
  BobForbiddenError,
  BobNotFoundError,
]);
const uuid = Schema.String.check(Schema.isUUID());
const text = (min: number, max: number) =>
  Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max));
const integer = (minimum: number, maximum: number) =>
  Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum, maximum }));
const ok = Schema.Struct({ ok: Schema.Boolean });
const requestId = text(8, 64);
const authIndex = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
const accountRange = Schema.Literals(["24h", "7d", "30d", "90d"]);
const Message = Schema.Struct({
  id: Schema.String,
  sessionId: Schema.String,
  userId: Schema.String,
  clientMessageId: Schema.NullOr(Schema.String),
  body: Schema.String,
  createdAt: Schema.String,
  userName: Schema.NullOr(Schema.String),
  userImage: Schema.NullOr(Schema.String),
});
const Artifact = Schema.Struct({
  ...ArtifactRecordSchema.fields,
  contentVersion: Schema.Number,
  lastEditedByUserId: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
});

/** Bob operator controls and collaborative planning, shared by every app. */
export const OperationsRpc = RpcGroup.make(
  Rpc.make("cockpit.status", {
    payload: Schema.Struct({ includeOoda: Schema.optional(Schema.Boolean) }),
    success: CockpitStatusSchema,
    error,
  }),
  Rpc.make("cockpit.stopSession", {
    payload: Schema.Struct({ sessionId: uuid }),
    success: Schema.Struct({ id: Schema.String, status: Schema.String }),
    error,
  }),
  Rpc.make("cockpit.retryItem", {
    payload: Schema.Struct({ workItemId: uuid }),
    success: Schema.Struct({ status: Schema.String, attempts: Schema.Number }),
    error,
  }),
  Rpc.make("cockpit.bumpPriority", {
    payload: Schema.Struct({
      workItemId: uuid,
      priority: Schema.Literals([0, 1, 2, 3, 4]),
    }),
    success: Schema.Struct({ queueSortOrder: Schema.Number }),
    error,
  }),
  Rpc.make("cockpit.setDispatchEnabled", {
    payload: Schema.Struct({ enabled: Schema.Boolean }),
    success: Schema.Struct({ enabled: Schema.Boolean }),
    error,
  }),
  Rpc.make("cockpit.setBudget", {
    payload: Schema.Struct({
      dailyCap: Schema.optional(integer(1, 500)),
      concurrency: Schema.optional(integer(1, 16)),
    }),
    success: Schema.Record(Schema.String, Schema.Number),
    error,
  }),
  Rpc.make("cockpit.setAgentEnabled", {
    payload: Schema.Struct({ agent: Schema.String, enabled: Schema.Boolean }),
    success: Schema.Struct({ disabledAgents: Schema.Array(Schema.String) }),
    error,
  }),
  Rpc.make("cockpit.triggerReview", {
    payload: Schema.Struct({ pullRequestId: uuid }),
    success: Schema.Struct({
      dispatched: Schema.Boolean,
      sessionId: Schema.NullOr(Schema.String),
    }),
    error,
  }),
  Rpc.make("cockpit.reviewPr", {
    payload: Schema.Struct({
      pullRequestId: uuid,
      verdict: Schema.Literals(["APPROVE", "REQUEST_CHANGES"]),
      body: Schema.optional(text(0, 4000)),
    }),
    success: Schema.Struct({ posted: Schema.Boolean }),
    error,
  }),
  Rpc.make("agentAuth.start", {
    payload: Schema.Struct({
      workspaceId: uuid,
      provider: Schema.Literals(["claude", "codex", "grok", "cursor-agent"]),
      requestId,
    }),
    success: Schema.Struct({ ok: Schema.Boolean, requestId: Schema.String }),
    error,
  }),
  Rpc.make("agentAuth.submitCode", {
    payload: Schema.Struct({
      workspaceId: uuid,
      requestId,
      value: text(1, 512),
    }),
    success: ok,
    error,
  }),
  Rpc.make("agentAuth.cancel", {
    payload: Schema.Struct({ workspaceId: uuid, requestId }),
    success: ok,
    error,
  }),
  Rpc.make("dispatchControl.set", {
    payload: Schema.Struct({
      workspaceId: uuid,
      requestId,
      action: Schema.Literals(["start", "stop"]),
    }),
    success: Schema.Struct({ ok: Schema.Boolean, requestId: Schema.String }),
    error,
  }),
  // BOB-76 budget cockpit. The state is the governor's read model; its shape
  // is BudgetStateWire / BudgetVerdict from @bob/ws (validated there, not here).
  Rpc.make("budget.state", {
    payload: Schema.Struct({}),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("budget.throughput", {
    payload: Schema.Struct({}),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("budget.setPolicy", {
    payload: Schema.Struct({
      policy: Schema.Record(Schema.String, Schema.Unknown),
      note: Schema.optional(text(1, 500)),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  // Which inference-proxy accounts served one run, and what each spent.
  Rpc.make("budget.runUsage", {
    payload: Schema.Struct({ runId: uuid }),
    success: Schema.Struct({
      runId: Schema.String,
      served: Schema.Array(
        Schema.Struct({
          provider: Schema.String,
          model: Schema.String,
          account: Schema.String,
          // The serving account's auth_index, for a link to its account page. Not a secret.
          authIndex: Schema.optional(Schema.String),
          requests: Schema.Number,
          failed: Schema.Number,
          inputTokens: Schema.Number,
          outputTokens: Schema.Number,
          reasoningTokens: Schema.Number,
          cacheReadTokens: Schema.Number,
          cacheCreationTokens: Schema.Number,
          totalTokens: Schema.Number,
          firstAt: Schema.String,
          lastAt: Schema.String,
        }),
      ),
    }),
    error,
  }),
  // Provider accounts (owner-only). Shapes are the Account*Wire types in
  // @bob/ws/accounts (packages/bob/src/ws/src/accounts/wire.ts), which the
  // web and the phone read; ranges are 24h, 7d, 30d or 90d.
  Rpc.make("accounts.list", {
    payload: Schema.Struct({}),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("accounts.detail", {
    payload: Schema.Struct({ authIndex: authIndex, range: accountRange }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("accounts.usage", {
    payload: Schema.Struct({
      range: accountRange,
      by: Schema.Literals(["model", "caller", "hour", "day"]),
      authIndex: Schema.optional(authIndex),
      provider: Schema.optional(text(1, 40)),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("accounts.events", {
    payload: Schema.Struct({
      authIndex: Schema.optional(authIndex),
      provider: Schema.optional(text(1, 40)),
      beforeId: Schema.optional(integer(1, Number.MAX_SAFE_INTEGER)),
      limit: Schema.optional(integer(1, 200)),
    }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("accounts.quotaHistory", {
    payload: Schema.Struct({ authIndex: authIndex, range: accountRange, window: Schema.optional(text(1, 80)) }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("accounts.topRuns", {
    payload: Schema.Struct({ authIndex: authIndex, range: accountRange, limit: Schema.optional(integer(1, 100)) }),
    success: Schema.Record(Schema.String, Schema.Unknown),
    error,
  }),
  Rpc.make("proxyControl.set", {
    payload: Schema.Struct({
      workspaceId: uuid,
      requestId,
      action: Schema.Literals(["refresh", "enable", "disable", "test", "verify", "reset_cooldown", "remove"]),
      accountId: Schema.optional(text(1, 256)),
    }),
    success: Schema.Struct({ ok: Schema.Boolean, requestId: Schema.String }),
    error,
  }),
  // The inference proxy's recent log lines, redacted on the runner; owner-only.
  Rpc.make("proxyControl.logs", {
    payload: Schema.Struct({
      workspaceId: uuid,
      requestId,
      after: Schema.optional(integer(1, Number.MAX_SAFE_INTEGER)),
      limit: Schema.optional(integer(1, 300)),
    }),
    success: Schema.Struct({
      ok: Schema.Boolean,
      requestId: Schema.String,
      logs: Schema.optional(
        Schema.Struct({
          lines: Schema.Array(Schema.String),
          latest: Schema.optional(Schema.Number),
          errorLogCount: Schema.optional(Schema.Number),
        }),
      ),
      detail: Schema.optional(Schema.String),
    }),
    error,
  }),
  // Owner-only proxy management beyond the account buttons, answered to the
  // caller alone. An action name and its parameters, never a URL or a config
  // path. `data` is ProxyManageData from @bob/ws (checked there, not here).
  Rpc.make("proxyControl.manage", {
    payload: Schema.Struct({
      workspaceId: uuid,
      requestId,
      action: Schema.Literals([
        "credential_fields_set",
        "credential_models",
        "client_pools_get",
        "client_pools_set",
        "routing_get",
        "routing_set",
        "session_affinity_release",
        "quota_history",
        "credit_history",
        "reset_credits_list",
        "reset_credit_redeem",
      ]),
      accountId: Schema.optional(text(1, 256)),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
    success: Schema.Struct({
      ok: Schema.Boolean,
      requestId: Schema.String,
      detail: Schema.optional(Schema.String),
      conflict: Schema.optional(Schema.Boolean),
      etag: Schema.optional(Schema.String),
      data: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
    error,
  }),
  // One step of signing an account in to the inference proxy. The answer is
  // returned to the caller alone: `start` carries the provider's sign-in URL.
  Rpc.make("proxyControl.signIn", {
    payload: Schema.Struct({
      workspaceId: uuid,
      requestId,
      step: Schema.Literals(["start", "status", "complete", "cancel"]),
      provider: Schema.optional(text(1, 64)),
      accountId: Schema.optional(text(1, 256)),
      state: Schema.optional(text(1, 512)),
      redirectUrl: Schema.optional(text(1, 4096)),
    }),
    success: Schema.Struct({
      ok: Schema.Boolean,
      requestId: Schema.String,
      signIn: Schema.optional(
        Schema.Struct({
          step: Schema.Literals(["start", "status", "complete", "cancel"]),
          status: Schema.Literals(["pending", "ok", "error", "cancelled"]),
          provider: Schema.optional(Schema.String),
          state: Schema.optional(Schema.String),
          url: Schema.optional(Schema.String),
          flow: Schema.optional(Schema.Literals(["redirect", "device"])),
          detail: Schema.optional(Schema.String),
        }),
      ),
      detail: Schema.optional(Schema.String),
    }),
    error,
  }),
  Rpc.make("planning.session.listMessages", {
    payload: Schema.Struct({
      sessionId: uuid,
      limit: Schema.optional(integer(1, 200)),
    }),
    success: Schema.Array(Message),
    error,
  }),
  Rpc.make("planning.session.sendMessage", {
    payload: Schema.Struct({
      sessionId: uuid,
      body: text(1, 4000),
      clientMessageId: Schema.optional(text(0, 128)),
    }),
    success: Message,
    error,
  }),
  Rpc.make("planning.session.listArtifacts", {
    payload: Schema.Struct({ sessionId: uuid }),
    success: Schema.Array(Artifact),
    error,
  }),
  Rpc.make("planning.session.updateArtifact", {
    payload: Schema.Struct({
      artifactId: uuid,
      content: Schema.String,
      title: Schema.optional(text(1, 256)),
      expectedVersion: Schema.optional(
        Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
      ),
    }),
    success: Artifact,
    error,
  }),
  Rpc.make("planning.session.commitAsChecklist", {
    payload: Schema.Struct({
      sessionId: uuid,
      worktreeId: Schema.optional(uuid),
      title: Schema.optional(Schema.String),
      goal: Schema.optional(Schema.String),
    }),
    success: Schema.Struct({
      planId: Schema.NullOr(Schema.String),
      worktreeId: Schema.NullOr(Schema.String),
      items: Schema.Number,
    }),
    error,
  }),
  Rpc.make("planning.skill.stats", {
    payload: Schema.Void,
    success: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        name: Schema.String,
        count: Schema.Number,
        successCount: Schema.Number,
        totalDurationMs: Schema.Number,
      }),
    ),
    error,
  }),
  Rpc.make("external.forgegraph.importAllApps", {
    payload: Schema.Struct({ workspaceId: uuid }),
    success: Schema.Struct({
      imported: Schema.Number,
      projects: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          key: Schema.String,
        }),
      ),
    }),
    error,
  }),
);
