// PlanningRpc — wire contract for Bob planning operations.
// 7B-4C Task 4: 21 core planning + agent procedures.
// 7B-4C Task 5: +15 planning.session.* procedures (36 total).
// 7B-4C Task 6: +11 planning.task.* + 8 planning.dispatch.* (55 total).
// 7B-4C Task 7: +6 planning.skill.* + 3 planning.snapshot.* + 3 planning.checkpoint.* (67 total).
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

import { BobNotFoundError, BobForbiddenError, BobConflictError } from "../errors.js";
import {
  PlanningStatusEnum,
  PlanningPriorityEnum,
  PlanningKindEnum,
  CycleStatusEnum,
  PlanningWorkspaceRecordSchema,
  PlanningProjectListItemSchema,
  PlanningProjectDetailSchema,
  PlanningTaskRecordSchema,
  PlanningTaskByIdentifierResultSchema,
  PlanningTaskMutationResultSchema,
  PlanningCommentRecordSchema,
  PlanningCommentCreateResultSchema,
  PlanningLinearSyncResultSchema,
  PlanningSearchResultSchema,
  PlanningLabelRecordSchema,
  PlanningCycleRecordSchema,
  PlanningUserRecordSchema,
  AgentClaimResultSchema,
  AgentProgressResultSchema,
  AgentCompleteResultSchema,
  AgentFailResultSchema,
  AgentArtifactSchema,
  AgentAvailableTaskSchema,
  AgentSessionResultSchema,
  AgentEndSessionResultSchema,
} from "../schemas/planning-core.js";
import { DailyPlanRecordSchema } from "../schemas/daily-plan.js";
import {
  PlanningSessionTypeEnum,
  PlanSessionRecordSchema,
  PlanDraftRecordSchema,
  PlanDraftDependencySchema,
  PlanArtifactResultSchema,
  PriorContextResultSchema,
  CommitPlanResultSchema,
  CommitPlanLocalResultSchema,
  LaunchContextSchema,
  SessionStartResultSchema,
  SessionGetResultSchema,
  OkResultSchema,
} from "../schemas/planning-session.js";
import {
  PlanStatusEnum,
  PlanTaskStatusEnum,
  PlanTaskPriorityEnum,
  WorktreePlanRecordSchema,
  PlanTaskItemRecordSchema,
  DispatchBatchRecordSchema,
  DispatchItemRecordSchema,
  DispatchBatchWithItemsSchema,
  DispatchStartedResultSchema,
  SuccessResultSchema,
  SkillCategoryEnum,
  SkillSourceEnum,
  ExecutionStatusEnum,
  SkillRecordSchema,
  SkillExecutionRecordSchema,
  SkillSeedResultSchema,
  WorkItemSnapshotRecordSchema,
  CheckpointRecordSchema,
  BranchFromResultSchema,
} from "../schemas/planning-ops.js";

import { PlanningDocumentsInput, PlanningDocumentsOutput } from "../schemas/planning-documents.js";

export const PlanningDocumentsRpc = Rpc.make("planning.documents", {
  payload: PlanningDocumentsInput,
  success: PlanningDocumentsOutput,
  error: Schema.Union([BobNotFoundError, BobForbiddenError, BobConflictError]),
});

export const PlanningListWorkspacesRpc = Rpc.make("planning.listWorkspaces", {
  payload: Schema.Void,
  success: Schema.Array(PlanningWorkspaceRecordSchema),
  error: BobNotFoundError,
});

export const PlanningListProjectsRpc = Rpc.make("planning.listProjects", {
  payload: Schema.Struct({ workspaceId: Schema.String }),
  success: Schema.Array(PlanningProjectListItemSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningGetProjectRpc = Rpc.make("planning.getProject", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Schema.NullOr(PlanningProjectDetailSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningListTasksRpc = Rpc.make("planning.listTasks", {
  payload: Schema.Struct({
    workspaceId: Schema.String,
    projectId: Schema.optional(Schema.String),
    status: Schema.optional(PlanningStatusEnum),
    priority: Schema.optional(PlanningPriorityEnum),
    assigneeId: Schema.optional(Schema.String),
    search: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Number),
  }),
  success: Schema.Array(PlanningTaskRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningGetTaskRpc = Rpc.make("planning.getTask", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Schema.NullOr(PlanningTaskRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningGetTaskByIdentifierRpc = Rpc.make(
  "planning.getTaskByIdentifier",
  {
    payload: Schema.Struct({
      identifier: Schema.String,
      workspaceId: Schema.optional(Schema.String),
    }),
    success: Schema.NullOr(PlanningTaskByIdentifierResultSchema),
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningCreateTaskRpc = Rpc.make("planning.createTask", {
  payload: Schema.Struct({
    projectId: Schema.String,
    title: Schema.String,
    description: Schema.optional(Schema.String),
    completionPolicy: Schema.optional(Schema.Literals(["implementation", "production", "publication", "operational"])),
    acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
    kind: Schema.optional(PlanningKindEnum),
    status: Schema.optional(PlanningStatusEnum),
    priority: Schema.optional(PlanningPriorityEnum),
    assigneeId: Schema.optional(Schema.String),
    labelIds: Schema.optional(Schema.Array(Schema.String)),
    dueDate: Schema.optional(Schema.String),
  }),
  success: PlanningTaskMutationResultSchema,
  error: Schema.Union([BobNotFoundError, BobForbiddenError, BobConflictError]),
});

export const PlanningUpdateTaskRpc = Rpc.make("planning.updateTask", {
  payload: Schema.Struct({
    id: Schema.String,
    title: Schema.optional(Schema.String),
    description: Schema.optional(Schema.String),
    status: Schema.optional(PlanningStatusEnum),
    priority: Schema.optional(PlanningPriorityEnum),
    assigneeId: Schema.optional(Schema.NullOr(Schema.String)),
    dueDate: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  success: PlanningTaskMutationResultSchema,
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningAddCommentRpc = Rpc.make("planning.addComment", {
  payload: Schema.Struct({
    issueId: Schema.String,
    body: Schema.String,
  }),
  success: PlanningCommentCreateResultSchema,
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningListCommentsRpc = Rpc.make("planning.listComments", {
  payload: Schema.Struct({
    issueId: Schema.String,
    includeReplies: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Array(PlanningCommentRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningSearchTasksRpc = Rpc.make("planning.searchTasks", {
  payload: Schema.Struct({
    workspaceId: Schema.String,
    query: Schema.String,
    limit: Schema.optional(Schema.Number),
  }),
  success: Schema.Array(PlanningSearchResultSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningListLabelsRpc = Rpc.make("planning.listLabels", {
  payload: Schema.Struct({ workspaceId: Schema.String }),
  success: Schema.Array(PlanningLabelRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningListCyclesRpc = Rpc.make("planning.listCycles", {
  payload: Schema.Struct({
    workspaceId: Schema.String,
    status: Schema.optional(CycleStatusEnum),
  }),
  success: Schema.Array(PlanningCycleRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningSyncLinearProjectsRpc = Rpc.make(
  "planning.syncLinearProjects",
  {
    payload: Schema.Struct({
      workspaceId: Schema.String,
      importIssues: Schema.optional(Schema.Boolean),
    }),
    success: PlanningLinearSyncResultSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningGetCurrentUserRpc = Rpc.make("planning.getCurrentUser", {
  payload: Schema.Void,
  success: PlanningUserRecordSchema,
  error: BobNotFoundError,
});

// --- Agent procedures ---

export const PlanningAgentClaimTaskRpc = Rpc.make("planning.agentClaimTask", {
  payload: Schema.Struct({
    agentId: Schema.String,
    issueId: Schema.String,
    sessionId: Schema.optional(Schema.String),
  }),
  success: AgentClaimResultSchema,
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningAgentReportProgressRpc = Rpc.make(
  "planning.agentReportProgress",
  {
    payload: Schema.Struct({
      taskRunId: Schema.String,
      progress: Schema.String,
    }),
    success: AgentProgressResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningAgentCompleteTaskRpc = Rpc.make(
  "planning.agentCompleteTask",
  {
    payload: Schema.Struct({
      taskRunId: Schema.String,
      summary: Schema.optional(Schema.String),
      artifacts: Schema.optional(Schema.Array(AgentArtifactSchema)),
      markIssueDone: Schema.optional(Schema.Boolean),
    }),
    success: AgentCompleteResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningAgentFailTaskRpc = Rpc.make("planning.agentFailTask", {
  payload: Schema.Struct({
    taskRunId: Schema.String,
    errorCode: Schema.String,
    errorMessage: Schema.String,
    recoverable: Schema.optional(Schema.Boolean),
    returnToBacklog: Schema.optional(Schema.Boolean),
  }),
  success: AgentFailResultSchema,
  error: BobNotFoundError,
});

export const PlanningAgentGetAvailableTasksRpc = Rpc.make(
  "planning.agentGetAvailableTasks",
  {
    payload: Schema.Struct({
      agentId: Schema.String,
      workspaceId: Schema.String,
      limit: Schema.optional(Schema.Number),
    }),
    success: Schema.Array(AgentAvailableTaskSchema),
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningAgentStartSessionRpc = Rpc.make(
  "planning.agentStartSession",
  {
    payload: Schema.Struct({
      agentId: Schema.String,
      workspaceId: Schema.String,
      clientInfo: Schema.optional(Schema.String),
    }),
    success: AgentSessionResultSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningAgentEndSessionRpc = Rpc.make(
  "planning.agentEndSession",
  {
    payload: Schema.Struct({ sessionId: Schema.String }),
    success: AgentEndSessionResultSchema,
    error: BobNotFoundError,
  },
);

// --- Planning session procedures (Task 5) ---

export const PlanningSessionCreateRpc = Rpc.make("planning.session.create", {
  payload: Schema.Struct({
    workspaceId: Schema.optional(Schema.String),
    projectId: Schema.optional(Schema.String),
    workingDirectory: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    workItemId: Schema.optional(Schema.String),
    planningSessionType: Schema.optional(PlanningSessionTypeEnum),
  }),
  success: PlanSessionRecordSchema,
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningSessionStartRpc = Rpc.make("planning.session.start", {
  payload: Schema.Struct({
    sessionId: Schema.String,
    workspaceId: Schema.String,
    projectId: Schema.String,
    projectName: Schema.String,
    workingDirectory: Schema.String,
    launchContext: Schema.optional(LaunchContextSchema),
  }),
  success: SessionStartResultSchema,
  error: BobNotFoundError,
});

export const PlanningSessionGetRpc = Rpc.make("planning.session.get", {
  payload: Schema.Struct({ sessionId: Schema.String }),
  success: SessionGetResultSchema,
  error: BobNotFoundError,
});

export const PlanningSessionListRpc = Rpc.make("planning.session.list", {
  payload: Schema.Struct({
    workspaceId: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Number),
  }),
  success: Schema.Array(PlanSessionRecordSchema),
  error: BobNotFoundError,
});

export const PlanningSessionListByWorkItemRpc = Rpc.make(
  "planning.session.listByWorkItem",
  {
    payload: Schema.Struct({
      workItemId: Schema.String,
      limit: Schema.optional(Schema.Number),
    }),
    success: Schema.Array(PlanSessionRecordSchema),
    error: BobNotFoundError,
  },
);

export const PlanningSessionGetActiveForWorkItemRpc = Rpc.make(
  "planning.session.getActiveForWorkItem",
  {
    payload: Schema.Struct({ workItemId: Schema.String }),
    success: Schema.NullOr(PlanSessionRecordSchema),
    error: BobNotFoundError,
  },
);

export const PlanningSessionSaveArtifactRpc = Rpc.make(
  "planning.session.saveArtifact",
  {
    payload: Schema.Struct({
      sessionId: Schema.String,
      workItemId: Schema.String,
      title: Schema.String,
      content: Schema.String,
      planningSessionType: Schema.optional(PlanningSessionTypeEnum),
    }),
    success: PlanArtifactResultSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSessionGetPriorContextRpc = Rpc.make(
  "planning.session.getPriorContext",
  {
    payload: Schema.Struct({
      workItemId: Schema.String,
      excludeSessionId: Schema.optional(Schema.String),
      maxChars: Schema.optional(Schema.Number),
    }),
    success: PriorContextResultSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSessionCreateDraftRpc = Rpc.make(
  "planning.session.createDraft",
  {
    payload: Schema.Struct({
      sessionId: Schema.String,
      workspaceId: Schema.String,
      projectId: Schema.String,
      title: Schema.String,
      description: Schema.optional(Schema.String),
      acceptanceCriteria: Schema.optional(Schema.NullOr(Schema.String)),
      kind: Schema.optional(PlanningKindEnum),
      priority: Schema.optional(PlanningPriorityEnum),
      sortOrder: Schema.optional(Schema.Number),
    }),
    success: PlanDraftRecordSchema,
    error: BobNotFoundError,
  },
);

export const PlanningSessionUpdateDraftRpc = Rpc.make(
  "planning.session.updateDraft",
  {
    payload: Schema.Struct({
      id: Schema.String,
      title: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
      acceptanceCriteria: Schema.optional(Schema.NullOr(Schema.String)),
      kind: Schema.optional(PlanningKindEnum),
      priority: Schema.optional(PlanningPriorityEnum),
      sortOrder: Schema.optional(Schema.Number),
    }),
    success: PlanDraftRecordSchema,
    error: BobNotFoundError,
  },
);

export const PlanningSessionRemoveDraftRpc = Rpc.make(
  "planning.session.removeDraft",
  {
    payload: Schema.Struct({ id: Schema.String }),
    success: OkResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningSessionSetDependencyRpc = Rpc.make(
  "planning.session.setDependency",
  {
    payload: Schema.Struct({
      draftId: Schema.String,
      dependsOnDraftId: Schema.String,
    }),
    success: PlanDraftDependencySchema,
    error: BobNotFoundError,
  },
);

export const PlanningSessionRemoveDependencyRpc = Rpc.make(
  "planning.session.removeDependency",
  {
    payload: Schema.Struct({
      draftId: Schema.String,
      dependsOnDraftId: Schema.String,
    }),
    success: OkResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningSessionCommitPlanRpc = Rpc.make(
  "planning.session.commitPlan",
  {
    payload: Schema.Struct({ sessionId: Schema.String }),
    success: CommitPlanResultSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSessionCommitPlanLocalRpc = Rpc.make(
  "planning.session.commitPlanLocal",
  {
    payload: Schema.Struct({
      sessionId: Schema.String,
      parentWorkItemId: Schema.String,
    }),
    success: CommitPlanLocalResultSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

// --- Worktree plan + task item procedures (Task 6: planning.task.*) ---

export const PlanningTaskListRpc = Rpc.make("planning.task.list", {
  payload: Schema.Struct({
    worktreeId: Schema.optional(Schema.String),
  }),
  success: Schema.Array(WorktreePlanRecordSchema),
  error: BobNotFoundError,
});

export const PlanningTaskByIdRpc = Rpc.make("planning.task.byId", {
  payload: Schema.Struct({ id: Schema.String }),
  success: WorktreePlanRecordSchema,
  error: BobNotFoundError,
});

export const PlanningTaskByWorktreeRpc = Rpc.make(
  "planning.task.byWorktree",
  {
    payload: Schema.Struct({ worktreeId: Schema.String }),
    success: Schema.NullOr(WorktreePlanRecordSchema),
    error: BobNotFoundError,
  },
);

export const PlanningTaskCreateRpc = Rpc.make("planning.task.create", {
  payload: Schema.Struct({
    worktreeId: Schema.String,
    filePath: Schema.String,
    title: Schema.optional(Schema.String),
    goal: Schema.optional(Schema.String),
    status: Schema.optional(PlanStatusEnum),
    planningTaskId: Schema.optional(Schema.String),
  }),
  success: WorktreePlanRecordSchema,
  error: BobNotFoundError,
});

export const PlanningTaskUpdateRpc = Rpc.make("planning.task.update", {
  payload: Schema.Struct({
    id: Schema.String,
    title: Schema.optional(Schema.String),
    goal: Schema.optional(Schema.String),
    status: Schema.optional(PlanStatusEnum),
    planningTaskId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  success: WorktreePlanRecordSchema,
  error: BobNotFoundError,
});

export const PlanningTaskDeleteRpc = Rpc.make("planning.task.delete", {
  payload: Schema.Struct({ id: Schema.String }),
  success: SuccessResultSchema,
  error: BobNotFoundError,
});

export const PlanningTaskSyncFromFileRpc = Rpc.make(
  "planning.task.syncFromFile",
  {
    payload: Schema.Struct({ id: Schema.String }),
    success: SuccessResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningTaskAddTaskRpc = Rpc.make("planning.task.addTask", {
  payload: Schema.Struct({
    planId: Schema.String,
    taskKey: Schema.String,
    content: Schema.String,
    status: Schema.optional(PlanTaskStatusEnum),
    priority: Schema.optional(PlanTaskPriorityEnum),
    parentTaskKey: Schema.optional(Schema.String),
    sortOrder: Schema.optional(Schema.Number),
  }),
  success: PlanTaskItemRecordSchema,
  error: BobNotFoundError,
});

export const PlanningTaskUpdateTaskRpc = Rpc.make(
  "planning.task.updateTask",
  {
    payload: Schema.Struct({
      id: Schema.String,
      content: Schema.optional(Schema.String),
      status: Schema.optional(PlanTaskStatusEnum),
      priority: Schema.optional(PlanTaskPriorityEnum),
      sortOrder: Schema.optional(Schema.Number),
    }),
    success: PlanTaskItemRecordSchema,
    error: BobNotFoundError,
  },
);

export const PlanningTaskDeleteTaskRpc = Rpc.make(
  "planning.task.deleteTask",
  {
    payload: Schema.Struct({ id: Schema.String }),
    success: SuccessResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningTaskReorderTasksRpc = Rpc.make(
  "planning.task.reorderTasks",
  {
    payload: Schema.Struct({
      planId: Schema.String,
      taskIds: Schema.Array(Schema.String),
    }),
    success: SuccessResultSchema,
    error: BobNotFoundError,
  },
);

// --- Dispatch procedures (Task 6: planning.dispatch.*) ---

export const PlanningDispatchCreateBatchRpc = Rpc.make(
  "planning.dispatch.createBatch",
  {
    payload: Schema.Struct({
      sessionId: Schema.String,
      concurrency: Schema.optional(Schema.Number),
      tasks: Schema.Array(
        Schema.Struct({
          draftId: Schema.String,
          taskId: Schema.String,
          identifier: Schema.String,
        }),
      ),
    }),
    success: DispatchBatchWithItemsSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningDispatchGetBatchRpc = Rpc.make(
  "planning.dispatch.getBatch",
  {
    payload: Schema.Struct({ batchId: Schema.String, workItemId: Schema.optional(Schema.String) }),
    success: DispatchBatchWithItemsSchema,
    error: BobNotFoundError,
  },
);

export const PlanningDispatchUpdateItemAgentRpc = Rpc.make(
  "planning.dispatch.updateItemAgent",
  {
    payload: Schema.Struct({
      itemId: Schema.String,
      agentType: Schema.String,
    }),
    success: DispatchItemRecordSchema,
    error: BobNotFoundError,
  },
);

export const PlanningDispatchUpdateConcurrencyRpc = Rpc.make(
  "planning.dispatch.updateConcurrency",
  {
    payload: Schema.Struct({
      batchId: Schema.String,
      concurrency: Schema.Number,
    }),
    success: DispatchBatchRecordSchema,
    error: BobNotFoundError,
  },
);

export const PlanningDispatchDispatchRpc = Rpc.make(
  "planning.dispatch.dispatch",
  {
    payload: Schema.Struct({ batchId: Schema.String }),
    success: DispatchStartedResultSchema,
    error: BobNotFoundError,
  },
);

export const PlanningDispatchCheckProgressRpc = Rpc.make(
  "planning.dispatch.checkProgress",
  {
    payload: Schema.Struct({ batchId: Schema.String }),
    success: DispatchBatchWithItemsSchema,
    error: BobNotFoundError,
  },
);

export const PlanningDispatchListBatchesRpc = Rpc.make(
  "planning.dispatch.listBatches",
  {
    payload: Schema.Struct({
      workItemId: Schema.optional(Schema.String),
      status: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Number),
    }),
    success: Schema.Array(DispatchBatchRecordSchema),
    error: BobNotFoundError,
  },
);

export const PlanningDispatchResetPipelineStateRpc = Rpc.make(
  "planning.dispatch.resetPipelineState",
  {
    payload: Schema.Struct({ itemId: Schema.String }),
    success: OkResultSchema,
    error: BobNotFoundError,
  },
);

// --- Skill procedures (Task 7: planning.skill.*) ---

export const PlanningSkillListRpc = Rpc.make("planning.skill.list", {
  payload: Schema.Struct({
    category: Schema.optional(SkillCategoryEnum),
    source: Schema.optional(SkillSourceEnum),
  }),
  success: Schema.Array(SkillRecordSchema),
  error: BobNotFoundError,
});

export const PlanningSkillSeedRpc = Rpc.make("planning.skill.seed", {
  payload: Schema.Void,
  success: SkillSeedResultSchema,
  error: BobNotFoundError,
});

export const PlanningSkillGetExecutionRpc = Rpc.make(
  "planning.skill.getExecution",
  {
    payload: Schema.Struct({ id: Schema.String }),
    success: Schema.NullOr(SkillExecutionRecordSchema),
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSkillListExecutionsRpc = Rpc.make(
  "planning.skill.listExecutions",
  {
    payload: Schema.Struct({
      sessionId: Schema.optional(Schema.String),
      workItemId: Schema.optional(Schema.String),
    }),
    success: Schema.Array(SkillExecutionRecordSchema),
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSkillRecordExecutionRpc = Rpc.make(
  "planning.skill.recordExecution",
  {
    payload: Schema.Struct({
      sessionId: Schema.optional(Schema.String),
      skillId: Schema.optional(Schema.String),
      skillSlug: Schema.String,
      workItemId: Schema.optional(Schema.String),
      parentExecutionId: Schema.optional(Schema.String),
      status: Schema.optional(ExecutionStatusEnum),
      input: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
    success: SkillExecutionRecordSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSkillUpdateExecutionRpc = Rpc.make(
  "planning.skill.updateExecution",
  {
    payload: Schema.Struct({
      id: Schema.String,
      status: Schema.optional(ExecutionStatusEnum),
      output: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      findings: Schema.optional(Schema.Array(Schema.Unknown)),
      completedAt: Schema.optional(Schema.String),
      durationMs: Schema.optional(Schema.Number),
    }),
    success: SkillExecutionRecordSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

// --- Snapshot procedures (Task 7: planning.snapshot.*) ---

export const PlanningSnapshotCreateRpc = Rpc.make(
  "planning.snapshot.create",
  {
    payload: Schema.Struct({
      workItemId: Schema.String,
      stage: Schema.String,
      data: Schema.Record(Schema.String, Schema.Unknown),
    }),
    success: WorkItemSnapshotRecordSchema,
    error: Schema.Union([BobNotFoundError, BobForbiddenError]),
  },
);

export const PlanningSnapshotListRpc = Rpc.make("planning.snapshot.list", {
  payload: Schema.Struct({ workItemId: Schema.String }),
  success: Schema.Array(WorkItemSnapshotRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

export const PlanningSnapshotGetRpc = Rpc.make("planning.snapshot.get", {
  payload: Schema.Struct({ id: Schema.String }),
  success: Schema.NullOr(WorkItemSnapshotRecordSchema),
  error: Schema.Union([BobNotFoundError, BobForbiddenError]),
});

// --- Checkpoint procedures (Task 7: planning.checkpoint.*) ---

export const PlanningCheckpointCreateRpc = Rpc.make(
  "planning.checkpoint.create",
  {
    payload: Schema.Struct({
      sessionId: Schema.String,
      turnNumber: Schema.Number,
      eventSeq: Schema.Number,
      label: Schema.optional(Schema.String),
      snapshotData: Schema.optional(
        Schema.Record(Schema.String, Schema.Unknown),
      ),
      gitRef: Schema.optional(Schema.String),
    }),
    success: CheckpointRecordSchema,
    error: BobNotFoundError,
  },
);

export const PlanningCheckpointListRpc = Rpc.make(
  "planning.checkpoint.list",
  {
    payload: Schema.Struct({ sessionId: Schema.String }),
    success: Schema.Array(CheckpointRecordSchema),
    error: BobNotFoundError,
  },
);

export const PlanningCheckpointBranchFromRpc = Rpc.make(
  "planning.checkpoint.branchFrom",
  {
    payload: Schema.Struct({ checkpointId: Schema.String }),
    success: BranchFromResultSchema,
    error: BobNotFoundError,
  },
);

// ---------------------------------------------------------------------------
// planning.dailyPlan.* — the daily loop: plan in the morning, approve, review
// at night. One plan per workspace per UTC day.
// ---------------------------------------------------------------------------

/** Today's plan (or a given date). Null when nothing has been planned yet. */
export const PlanningDailyPlanGetRpc = Rpc.make("planning.dailyPlan.get", {
  payload: Schema.Struct({
    workspaceId: Schema.String,
    /** "YYYY-MM-DD" UTC; defaults to today. */
    planDate: Schema.optional(Schema.String),
  }),
  success: Schema.NullOr(DailyPlanRecordSchema),
  error: BobNotFoundError,
});

export const PlanningDailyPlanListRpc = Rpc.make("planning.dailyPlan.list", {
  payload: Schema.Struct({
    workspaceId: Schema.String,
    limit: Schema.optional(Schema.Number),
  }),
  success: Schema.Array(DailyPlanRecordSchema),
  error: BobNotFoundError,
});

/**
 * Build (or rebuild, while still a draft) today's plan now rather than
 * waiting for the morning cron. Runs the intake first.
 */
export const PlanningDailyPlanGenerateRpc = Rpc.make("planning.dailyPlan.generate", {
  payload: Schema.Struct({
    workspaceId: Schema.String,
    planDate: Schema.optional(Schema.String),
  }),
  success: DailyPlanRecordSchema,
  error: Schema.Union([BobNotFoundError, BobConflictError]),
});

/**
 * Approve the plan. Optionally reorder first: `workItemIds` is the full
 * desired order. Approval writes that order into the dispatch queue so the
 * autonomous loop works the day in the order a person chose.
 */
export const PlanningDailyPlanApproveRpc = Rpc.make("planning.dailyPlan.approve", {
  payload: Schema.Struct({
    planId: Schema.String,
    workItemIds: Schema.optional(Schema.Array(Schema.String)),
  }),
  success: DailyPlanRecordSchema,
  error: Schema.Union([BobNotFoundError, BobConflictError]),
});

/** Close the plan with a review of what happened, now rather than at the evening cron. */
export const PlanningDailyPlanCloseRpc = Rpc.make("planning.dailyPlan.close", {
  payload: Schema.Struct({ planId: Schema.String }),
  success: DailyPlanRecordSchema,
  error: BobNotFoundError,
});

export const PlanningRpc = RpcGroup.make(
  PlanningDocumentsRpc,
  // Core planning (Task 4)
  PlanningListWorkspacesRpc,
  PlanningListProjectsRpc,
  PlanningGetProjectRpc,
  PlanningListTasksRpc,
  PlanningGetTaskRpc,
  PlanningGetTaskByIdentifierRpc,
  PlanningCreateTaskRpc,
  PlanningUpdateTaskRpc,
  PlanningAddCommentRpc,
  PlanningListCommentsRpc,
  PlanningSearchTasksRpc,
  PlanningListLabelsRpc,
  PlanningListCyclesRpc,
  PlanningSyncLinearProjectsRpc,
  PlanningGetCurrentUserRpc,
  // Agent procedures (Task 4)
  PlanningAgentClaimTaskRpc,
  PlanningAgentReportProgressRpc,
  PlanningAgentCompleteTaskRpc,
  PlanningAgentFailTaskRpc,
  PlanningAgentGetAvailableTasksRpc,
  PlanningAgentStartSessionRpc,
  PlanningAgentEndSessionRpc,
  // Planning session procedures (Task 5)
  PlanningSessionCreateRpc,
  PlanningSessionStartRpc,
  PlanningSessionGetRpc,
  PlanningSessionListRpc,
  PlanningSessionListByWorkItemRpc,
  PlanningSessionGetActiveForWorkItemRpc,
  PlanningSessionSaveArtifactRpc,
  PlanningSessionGetPriorContextRpc,
  PlanningSessionCreateDraftRpc,
  PlanningSessionUpdateDraftRpc,
  PlanningSessionRemoveDraftRpc,
  PlanningSessionSetDependencyRpc,
  PlanningSessionRemoveDependencyRpc,
  PlanningSessionCommitPlanRpc,
  PlanningSessionCommitPlanLocalRpc,
  // Worktree plan + task item procedures (Task 6)
  PlanningTaskListRpc,
  PlanningTaskByIdRpc,
  PlanningTaskByWorktreeRpc,
  PlanningTaskCreateRpc,
  PlanningTaskUpdateRpc,
  PlanningTaskDeleteRpc,
  PlanningTaskSyncFromFileRpc,
  PlanningTaskAddTaskRpc,
  PlanningTaskUpdateTaskRpc,
  PlanningTaskDeleteTaskRpc,
  PlanningTaskReorderTasksRpc,
  // Dispatch procedures (Task 6)
  PlanningDispatchCreateBatchRpc,
  PlanningDispatchGetBatchRpc,
  PlanningDispatchUpdateItemAgentRpc,
  PlanningDispatchUpdateConcurrencyRpc,
  PlanningDispatchDispatchRpc,
  PlanningDispatchCheckProgressRpc,
  PlanningDispatchListBatchesRpc,
  PlanningDispatchResetPipelineStateRpc,
  // Skill procedures (Task 7)
  PlanningSkillListRpc,
  PlanningSkillSeedRpc,
  PlanningSkillGetExecutionRpc,
  PlanningSkillListExecutionsRpc,
  PlanningSkillRecordExecutionRpc,
  PlanningSkillUpdateExecutionRpc,
  // Snapshot procedures (Task 7)
  PlanningSnapshotCreateRpc,
  PlanningSnapshotListRpc,
  PlanningSnapshotGetRpc,
  // Daily plan procedures
  PlanningDailyPlanGetRpc,
  PlanningDailyPlanListRpc,
  PlanningDailyPlanGenerateRpc,
  PlanningDailyPlanApproveRpc,
  PlanningDailyPlanCloseRpc,
  // Checkpoint procedures (Task 7)
  PlanningCheckpointCreateRpc,
  PlanningCheckpointListRpc,
  PlanningCheckpointBranchFromRpc,
);
