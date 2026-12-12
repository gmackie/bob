import { and, eq, inArray, notInArray, sql } from "@bob/db";
import { db } from "@bob/db/client";
import type {
  projects} from "@bob/db/schema";
import {
  dispatchBatches,
  dispatchItems,
  workItems,
  workspaceIntegrations,
  workspaceMembers,
} from "@bob/db/schema";

import {
  markDeliveryFailed,
  markDeliveryProcessed,
} from "./processWebhook";
import { ensureLinearProject } from "../linear/ensureLinearProject";
import {
  CLOSED_STATUSES,
  appendRecurrence,
  resolveRecurrence,
} from "../integrations/title-recurrence";
import { applyChangesRequested } from "../tracker/changesRequested";
import { traceWebhook } from "@bob/telemetry";

const LINEAR_BOB_ACTOR = "bob-automation";

interface LinearIssuePayload {
  action: "create" | "update" | "remove";
  type: "Issue";
  createdAt: string;
  data: {
    id: string;
    identifier: string;
    title: string;
    description: string | null;
    priority: number;
    state: {
      id: string;
      name: string;
      type: string;
    };
    team: {
      id: string;
      key: string;
    };
    project?: {
      id: string;
      name: string;
    } | null;
    assignee?: {
      id: string;
      name: string;
      email: string;
    } | null;
    // Optional: this interface describes an unchecked cast of the raw
    // webhook JSON body (see `payload as unknown as LinearIssuePayload`
    // below), so fields Linear's docs mark as always-present can still be
    // missing on malformed/older deliveries — kept optional rather than
    // asserted, with real `?? []` fallbacks at each read site.
    labels?: { id: string; name: string }[];
    creatorId?: string;
  };
  url: string;
  updatedFrom?: {
    stateId?: string;
    assigneeId?: string;
    title?: string;
    description?: string;
    priority?: number;
  };
}

function isBobOriginated(payload: LinearIssuePayload): boolean {
  if (payload.data.creatorId === LINEAR_BOB_ACTOR) return true;
  const labels = payload.data.labels ?? [];
  return labels.some((l) => l.name === "bob-managed");
}

function mapLinearStatusToBob(stateType: string): string {
  switch (stateType) {
    case "backlog":
      return "backlog";
    case "unstarted":
      return "todo";
    case "started":
      return "in_progress";
    case "completed":
      return "done";
    case "canceled": // Linear/Kanbanger spell the state type with one L
    case "cancelled":
      return "cancelled";
    default:
      return "draft";
  }
}

/**
 * Resolve the Bob project for a Linear issue, creating it if the Linear project
 * hasn't been onboarded yet. This means a new Linear project self-onboards the
 * first time one of its issues hits the webhook — no manual "connect project"
 * step. Issues with no Linear project land in a stable per-team project.
 *
 * Returns null only when no Linear integration exists for the issue's team.
 */
async function resolveOrCreateProjectForIssue(
  payload: LinearIssuePayload,
): Promise<{
  project: typeof projects.$inferSelect;
  integration: typeof workspaceIntegrations.$inferSelect;
} | null> {
  const teamId = payload.data.team.id;
  const integrations = await db
    .select()
    .from(workspaceIntegrations)
    .where(
      and(
        eq(workspaceIntegrations.provider, "linear"),
        eq(workspaceIntegrations.enabled, true),
        eq(workspaceIntegrations.linearTeamId, teamId),
      ),
    );

  const [integration] = integrations;
  if (!integration) return null;

  // Use the Linear project when present; otherwise a synthetic per-team id so
  // project-less issues land in one stable "team" project instead of scattering.
  const linearProjectId = payload.data.project?.id ?? `team:${teamId}`;
  const name =
    payload.data.project?.name ?? `${payload.data.team.key} (Linear)`;

  const { project } = await ensureLinearProject(db, {
    workspaceId: integration.workspaceId,
    linearProjectId,
    name,
    autoDispatch: false,
  });

  return { project, integration };
}

async function findOrCreateWorkItem(
  payload: LinearIssuePayload,
  projectId: string,
  workspaceId: string,
  ownerUserId: string,
): Promise<typeof workItems.$inferSelect> {
  // Match BOTH external-id formats — see linearSetup.syncLinearProjects. Older
  // rows are keyed by the Linear identifier ("GMA-5"), newer ones by the issue
  // UUID; matching only one format re-creates the issue and duplicates work.
  const existing = await db.query.workItems.findFirst({
    where: and(
      inArray(
        workItems.externalId,
        [payload.data.id, payload.data.identifier].filter(
          (v): v is string => typeof v === "string" && v.length > 0,
        ),
      ),
      eq(workItems.externalProvider, "linear"),
    ),
  });

  if (existing) return existing;

  // The upstream job mints a NEW issue id for the same title every week, so the
  // lookup above never matches and the board collected one copy per week. Fold
  // a recurrence into the open item instead, keeping its lineage.
  const reused = await reuseOpenRecurrence(payload, projectId, workspaceId);
  if (reused) return reused;

  const [created] = await db
    .insert(workItems)
    .values({
      ownerUserId,
      workspaceId,
      projectId,
      kind: "task",
      title: payload.data.title,
      description: payload.data.description,
      status: mapLinearStatusToBob(payload.data.state.type),
      externalId: payload.data.id,
      externalProvider: "linear",
      // The row is keyed by the issue UUID; keep the human identifier so
      // branch names, PR titles and commit trailers can carry it.
      sourceMetadata: { trackerIdentifier: payload.data.identifier },
    })
    .returning();

  if (!created) {
    throw new Error("Failed to create work item for Linear issue");
  }

  return created;
}

/**
 * Fold a recurring upstream issue into the open work item that already asks
 * for it, or return null when there is nothing to fold into.
 *
 * The SQL narrows on case-insensitive, trimmed title equality, which is
 * index-friendly and catches the byte-identical titles seen in production;
 * `resolveRecurrence` is the authority and re-checks with full normalisation.
 * A title differing only by internal whitespace is therefore not merged, which
 * is the safe direction: a visible duplicate beats losing a real request.
 */
async function reuseOpenRecurrence(
  payload: LinearIssuePayload,
  projectId: string,
  workspaceId: string,
): Promise<typeof workItems.$inferSelect | null> {
  const candidates = await db
    .select({
      id: workItems.id,
      title: workItems.title,
      status: workItems.status,
    })
    .from(workItems)
    .where(
      and(
        eq(workItems.workspaceId, workspaceId),
        eq(workItems.projectId, projectId),
        notInArray(workItems.status, [...CLOSED_STATUSES]),
        sql`lower(btrim(${workItems.title})) = lower(btrim(${payload.data.title}))`,
      ),
    )
    .limit(50);

  const outcome = resolveRecurrence({
    incoming: {
      title: payload.data.title,
      provider: "linear",
      externalId: payload.data.id,
      // Declared non-optional; resolveRecurrence normalises a missing value.
      externalUrl: payload.url,
    },
    candidates,
  });
  if (outcome.create) return null;

  const [current] = await db
    .select({ sourceMetadata: workItems.sourceMetadata })
    .from(workItems)
    .where(eq(workItems.id, outcome.reuseWorkItemId))
    .limit(1);

  const [updated] = await db
    .update(workItems)
    .set({
      sourceMetadata: appendRecurrence(
        current?.sourceMetadata,
        outcome.recurrence,
      ),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(workItems.id, outcome.reuseWorkItemId))
    .returning();

  console.log(
    `[linear-webhook] Issue ${payload.data.identifier} recurs an open work item ` +
      `(${outcome.reuseWorkItemId}); recorded its lineage instead of duplicating it`,
  );
  return updated ?? null;
}

async function handleIssueCreate(payload: LinearIssuePayload): Promise<void> {
  if (isBobOriginated(payload)) {
    console.log(
      `[linear-webhook] Skipping bob-originated issue ${payload.data.identifier}`,
    );
    return;
  }

  const match = await resolveOrCreateProjectForIssue(payload);

  if (!match) {
    console.log(
      `[linear-webhook] No Linear integration for team ${payload.data.team.key}, skipping`,
    );
    return;
  }

  const { project } = match;

  const owner = await db.query.workspaceMembers.findFirst({
    where: eq(workspaceMembers.workspaceId, project.workspaceId),
    columns: { userId: true },
    orderBy: (m, { asc }) => [asc(m.joinedAt)],
  });

  if (!owner) {
    console.log(`[linear-webhook] No workspace member found, skipping`);
    return;
  }

  // Always track the issue as a work item so it shows on the Board — this is
  // decoupled from autoDispatch, which only controls whether we ALSO run an
  // agent. (Previously autoDispatch=off skipped creation entirely, so synced
  // projects looked empty.)
  const workItem = await findOrCreateWorkItem(
    payload,
    project.id,
    project.workspaceId,
    owner.userId,
  );

  // Preserve tracker intake during the handoff, but never enqueue a second
  // executor alongside the coordinator. This value comes from the runtime.
  if (process.env.BOB_AUTOMATION_OWNER !== "legacy" || !project.automationSettings.autoDispatch) {
    console.log(
      `[linear-webhook] ${payload.data.identifier} tracked for project ${project.key} (automatic dispatch disabled)`,
    );
    return;
  }

  const [batch] = await db
    .insert(dispatchBatches)
    .values({
      userId: owner.userId,
      workspaceId: project.workspaceId,
      projectId: project.id,
      status: "dispatching",
      concurrency: 1,
      totalTasks: 1,
    })
    .returning();

  if (!batch) {
    throw new Error("Failed to create dispatch batch for Linear issue");
  }

  await db.insert(dispatchItems).values({
    batchId: batch.id,
    planningTaskId: workItem.id,
    planningTaskIdentifier: payload.data.identifier,
    title: payload.data.title,
    description: payload.data.description,
    agentType: "opencode",
    status: "queued",
    sortOrder: 0,
    planningProvider: "linear",
  });

  try {
    const { executeTask } = await import(
      "@bob/execution/runtime/taskExecutor"
    );

    const result = await executeTask(
      owner.userId,
      {
        id: workItem.id,
        identifier: payload.data.identifier,
        title: payload.data.title,
        description: payload.data.description,
        workspaceId: project.workspaceId,
        projectId: project.id,
        assigneeId: null,
        labels: (payload.data.labels ?? []).map((l) => l.name),
        priority: payload.data.priority,
        // Marks the run as tracker work: bob/GMA-612-<slug> branch naming.
        externalId: payload.data.id,
        externalProvider: "linear",
      },
      { agentType: "opencode" },
    );

    await db
      .update(dispatchItems)
      .set({ status: "running", taskRunId: result.taskRunId })
      .where(eq(dispatchItems.batchId, batch.id));

    await db
      .update(dispatchBatches)
      .set({ status: "running" })
      .where(eq(dispatchBatches.id, batch.id));

    console.log(
      `[linear-webhook] Dispatched ${payload.data.identifier} → taskRun ${result.taskRunId}`,
    );
  } catch (err) {
    console.error(
      `[linear-webhook] Failed to dispatch ${payload.data.identifier}:`,
      err,
    );

    await db
      .update(dispatchItems)
      .set({ status: "failed" })
      .where(eq(dispatchItems.batchId, batch.id));

    await db
      .update(dispatchBatches)
      .set({ status: "failed", failedTasks: 1 })
      .where(eq(dispatchBatches.id, batch.id));
  }
}

async function handleIssueUpdate(payload: LinearIssuePayload): Promise<void> {
  const existing = await db.query.workItems.findFirst({
    where: and(
      eq(workItems.externalId, payload.data.id),
      eq(workItems.externalProvider, "linear"),
    ),
  });

  // Onboard issues that were updated before their project was synced: create
  // the project (if needed) and the work item so it appears on the Board.
  if (!existing) {
    if (isBobOriginated(payload)) return;
    const match = await resolveOrCreateProjectForIssue(payload);
    if (!match) return;
    const owner = await db.query.workspaceMembers.findFirst({
      where: eq(workspaceMembers.workspaceId, match.project.workspaceId),
      columns: { userId: true },
      orderBy: (m, { asc }) => [asc(m.joinedAt)],
    });
    if (!owner) return;
    await findOrCreateWorkItem(
      payload,
      match.project.id,
      match.project.workspaceId,
      owner.userId,
    );
    return;
  }

  const updates: Record<string, unknown> = {};

  if (payload.updatedFrom?.title !== undefined) {
    updates.title = payload.data.title;
  }
  if (payload.updatedFrom?.description !== undefined) {
    updates.description = payload.data.description;
  }
  if (payload.updatedFrom?.stateId !== undefined) {
    const status = mapLinearStatusToBob(payload.data.state.type);
    // An item Bob has handed over for review moves back to "started" when the
    // reviewer requests changes. Mapping that to in_progress here would strand
    // it with no session behind it; the `Changes requested:` comment that
    // accompanies the move is what resumes the work (handleCommentCreate).
    const reviewBounce = existing.status === "in_review" && status === "in_progress";
    if (!reviewBounce) updates.status = status;
  }

  if (Object.keys(updates).length > 0) {
    await db
      .update(workItems)
      .set(updates)
      .where(eq(workItems.id, existing.id));
  }
}

interface LinearCommentPayload {
  action: "create" | "update" | "remove";
  type: "Comment";
  // Optional: an unchecked cast of raw webhook JSON (see LinearIssuePayload).
  data?: {
    id: string;
    body: string;
    issueId?: string;
    issue?: { id: string; identifier?: string } | null;
  };
}

/**
 * Kanbanger's "Request changes" adds a comment starting `Changes requested:`.
 * Route it to the work item so Bob resumes with the reviewer's note. Every
 * other comment is ignored here, as before.
 */
async function handleCommentCreate(payload: LinearCommentPayload): Promise<void> {
  const data = payload.data;
  if (!data?.id || typeof data.body !== "string") return;
  const keys = [data.issueId, data.issue?.id, data.issue?.identifier].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  const result = await applyChangesRequested(db, {
    issueKeys: keys,
    commentId: data.id,
    body: data.body,
    source: "webhook",
  });
  if (result.applied) {
    console.log(`[linear-webhook] changes requested on ${keys[0]} → ${result.route}`);
  }
}

async function handleIssueRemove(payload: LinearIssuePayload): Promise<void> {
  const existing = await db.query.workItems.findFirst({
    where: and(
      eq(workItems.externalId, payload.data.id),
      eq(workItems.externalProvider, "linear"),
    ),
  });

  if (!existing) return;

  await db
    .update(workItems)
    .set({ status: "cancelled" })
    .where(eq(workItems.id, existing.id));
}

export async function processLinearWebhook(
  eventType: string,
  payload: Record<string, unknown>,
  deliveryId: string,
): Promise<void> {
  return traceWebhook("linear", eventType, async () => {
    try {
      // `payload` is genuinely untyped webhook JSON — check the discriminant
      // field as `unknown` before committing to the full LinearIssuePayload
      // shape, so this is a real runtime filter (non-Issue payloads exist,
      // e.g. Comment/Project webhooks) rather than a statically-impossible
      // comparison against a cast-in literal type.
      const type = (payload as { type?: unknown }).type;
      if (type === "Comment") {
        const comment = payload as unknown as LinearCommentPayload;
        if (comment.action === "create") await handleCommentCreate(comment);
        await markDeliveryProcessed(deliveryId);
        return;
      }
      if (type !== "Issue") {
        await markDeliveryProcessed(deliveryId);
        return;
      }

      const linearPayload = payload as unknown as LinearIssuePayload;

      switch (linearPayload.action) {
        case "create":
          await handleIssueCreate(linearPayload);
          break;
        case "update":
          await handleIssueUpdate(linearPayload);
          break;
        case "remove":
          await handleIssueRemove(linearPayload);
          break;
      }

      await markDeliveryProcessed(deliveryId);
    } catch (error) {
      await markDeliveryFailed(
        deliveryId,
        error instanceof Error ? error.message : "Unknown error",
      );
      throw error;
    }
  });
}
