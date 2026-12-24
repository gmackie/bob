import { and, eq, inArray, notInArray, sql } from "@bob/db";
import { db } from "@bob/db/client";
import {
  dispatchBatches,
  dispatchItems,
  workItems,
} from "@bob/db/schema";

import {
  markDeliveryFailed,
  markDeliveryProcessed,
} from "./processWebhook";
import { syncTrackerIssue } from "../../handlers/linearSetup";
import type { TrackerIssueDetail } from "../linear/trackerSnapshot";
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

/** Rows are keyed by the issue UUID; older ones by the identifier ("GMA-5"). */
function trackedIssue(data: { id: string; identifier?: string }) {
  return and(
    inArray(
      workItems.externalId,
      [data.id, data.identifier].filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
    eq(workItems.externalProvider, "linear"),
  );
}

/**
 * Fold a recurring upstream issue into the open work item that already asks
 * for it. Returns false when there is nothing to fold into.
 *
 * The SQL narrows on case-insensitive, trimmed title equality, which is
 * index-friendly and catches the byte-identical titles seen in production;
 * `resolveRecurrence` is the authority and re-checks with full normalisation.
 * A title differing only by internal whitespace is therefore not merged, which
 * is the safe direction: a visible duplicate beats losing a real request.
 */
async function reuseOpenRecurrence(
  issue: TrackerIssueDetail,
  projectId: string,
  workspaceId: string,
): Promise<boolean> {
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
        sql`lower(btrim(${workItems.title})) = lower(btrim(${issue.title}))`,
      ),
    )
    .limit(50);

  const outcome = resolveRecurrence({
    incoming: {
      title: issue.title,
      provider: "linear",
      externalId: issue.id,
      externalUrl: issue.url,
    },
    candidates,
  });
  if (outcome.create) return false;

  const [current] = await db
    .select({ sourceMetadata: workItems.sourceMetadata })
    .from(workItems)
    .where(eq(workItems.id, outcome.reuseWorkItemId))
    .limit(1);

  await db
    .update(workItems)
    .set({
      sourceMetadata: appendRecurrence(
        current?.sourceMetadata,
        outcome.recurrence,
      ),
      updatedAt: new Date().toISOString(),
    })
    .where(eq(workItems.id, outcome.reuseWorkItemId));

  console.log(
    `[linear-webhook] Issue ${issue.identifier} recurs an open work item ` +
      `(${outcome.reuseWorkItemId}); recorded its lineage instead of duplicating it`,
  );
  return true;
}

async function handleIssueCreate(
  payload: LinearIssuePayload,
  workspaceId: string,
): Promise<void> {
  if (isBobOriginated(payload)) {
    console.log(
      `[linear-webhook] Skipping bob-originated issue ${payload.data.identifier}`,
    );
    return;
  }

  // Always track the issue as a work item so it shows on the Board — this is
  // decoupled from autoDispatch, which only controls whether we ALSO run an
  // agent.
  const synced = await syncIssue(payload, workspaceId);
  if (!synced?.created || !synced.project) return;
  const { issue, project, workItemId, ownerUserId } = synced;

  // Preserve tracker intake during the handoff, but never enqueue a second
  // executor alongside the coordinator. This value comes from the runtime.
  // Only a card in Todo may run: Backlog is the human gate, and a started card
  // is someone else's work.
  if (
    process.env.BOB_AUTOMATION_OWNER !== "legacy" ||
    !project.automationSettings.autoDispatch ||
    issue.state?.type !== "unstarted"
  ) {
    console.log(`[linear-webhook] ${issue.identifier} tracked for project ${project.key}`);
    return;
  }

  const [batch] = await db
    .insert(dispatchBatches)
    .values({
      userId: ownerUserId,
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
    planningTaskId: workItemId,
    planningTaskIdentifier: issue.identifier,
    title: issue.title,
    description: issue.description,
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
      ownerUserId,
      {
        id: workItemId,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        workspaceId: project.workspaceId,
        projectId: project.id,
        assigneeId: null,
        labels: issue.labels.nodes.map((l) => l.name),
        priority: issue.priority ?? 0,
        // Marks the run as tracker work: bob/GMA-612-<slug> branch naming.
        externalId: issue.id,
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
      `[linear-webhook] Dispatched ${issue.identifier} → taskRun ${result.taskRunId}`,
    );
  } catch (err) {
    console.error(
      `[linear-webhook] Failed to dispatch ${issue.identifier}:`,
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

async function handleIssueUpdate(
  payload: LinearIssuePayload,
  workspaceId: string,
): Promise<void> {
  // An issue updated before Bob ever saw it is imported here, never run.
  const synced = await syncIssue(payload, workspaceId);
  if (!synced || synced.created) return;

  const updates: Partial<typeof workItems.$inferInsert> = {};
  if (payload.updatedFrom?.title !== undefined) {
    updates.title = (synced.issue.title || "Untitled").slice(0, 256);
  }
  if (payload.updatedFrom?.description !== undefined) {
    updates.description = synced.issue.description;
  }
  if (Object.keys(updates).length > 0) {
    await db.update(workItems).set(updates).where(eq(workItems.id, synced.workItemId));
  }
}

function syncIssue(payload: LinearIssuePayload, workspaceId: string) {
  return syncTrackerIssue(
    db,
    { workspaceId, issueId: payload.data.id },
    {
      // The upstream job mints a NEW issue id for the same title every week, so
      // matching on the id never finds the last copy and the board collected
      // one per week. Fold a recurrence into the open item, keeping its lineage.
      foldInto: (issue, projectId) => reuseOpenRecurrence(issue, projectId, workspaceId),
    },
  );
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
  await db.update(workItems).set({ status: "cancelled" }).where(trackedIssue(payload.data));
}

export async function processLinearWebhook(
  eventType: string,
  payload: Record<string, unknown>,
  deliveryId: string,
  /** The Bob workspace whose signing secret verified this delivery. */
  workspaceId: string,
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
          await handleIssueCreate(linearPayload, workspaceId);
          break;
        case "update":
          await handleIssueUpdate(linearPayload, workspaceId);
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
