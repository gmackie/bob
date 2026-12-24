import { PINNED_TITLE, REPORT_MARKER } from "../services/digest/destination.js";
/**
 * Linear setup handler functions — list and connect Linear projects to Bob
 * projects.
 *
 * Phase 7B-4D-beta Task 7.
 */
import { TRPCError } from "@trpc/server";
import { eq, and, inArray } from "@bob/db";
import type { Db } from "@bob/db/client";
import {
  projects,
  workItems,
  workspaceIntegrations,
  workspaceMembers,
} from "@bob/db/schema";
import { LinearClient } from "@linear/sdk";

import {
  ensureLinearProject,
  isOpenLinearState,
} from "../services/linear/ensureLinearProject.js";
import { agentOverrideFromLabels } from "../services/linear/agentLabel.js";
import { queueOrderForPriority } from "../services/linear/priority.js";
import { importedStatus, reconcileImportedStatus } from "../services/linear/reconcileStatus.js";
import type {
  TrackerGraphQL,
  TrackerIssue,
  TrackerIssueDetail,
  TrackerReadOptions,
} from "../services/linear/trackerSnapshot.js";
import {
  readTrackerComments,
  readTrackerIssue,
  readTrackerIssues,
  readTrackerProjects,
} from "../services/linear/trackerSnapshot.js";
import {
  applyChangesRequested,
  findChangesRequestComment,
  readChangesRequested,
} from "../services/tracker/changesRequested.js";

import type { HandlerContext } from "./context.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function getLinearClient(db: Db, workspaceId: string): Promise<LinearClient> {
  const integration = await db
    .select()
    .from(workspaceIntegrations)
    .where(
      and(
        eq(workspaceIntegrations.workspaceId, workspaceId),
        eq(workspaceIntegrations.provider, "linear"),
        eq(workspaceIntegrations.enabled, true),
      ),
    )
    .then((rows) => rows[0]);

  if (!integration?.apiKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Linear integration not configured. Set up an API key first.",
    });
  }

  // A NULL linearApiUrl keeps the SDK's default (api.linear.app). Setting it
  // points the same SDK at a Linear-API-compatible instance — e.g. Kanbanger —
  // which speaks the identical wire protocol and accepts lin_api_/lc_ keys.
  return new LinearClient({
    apiKey: integration.apiKey,
    ...(integration.linearApiUrl ? { apiUrl: integration.linearApiUrl } : {}),
  });
}

async function assertWorkspaceAccess(db: Db, userId: string, workspaceId: string) {
  const membership = await db.query.workspaceMembers.findFirst({
    where: and(
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    ),
    columns: { id: true },
  });

  if (!membership) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
}

// ---------------------------------------------------------------------------
// Handler functions
// ---------------------------------------------------------------------------

export async function listLinearProjects(
  ctx: HandlerContext,
  input: { workspaceId: string },
) {
  await assertWorkspaceAccess(ctx.db, ctx.userId, input.workspaceId);
  const client = await getLinearClient(ctx.db, input.workspaceId);

  const result = await client.projects({ first: 100 });
  return result.nodes.map((project) => ({
    id: project.id,
    name: project.name,
    key: project.slugId || project.id.slice(0, 8),
    state: project.state,
  }));
}

export async function connectLinearProject(
  ctx: HandlerContext,
  input: {
    projectId: string;
    linearProjectId?: string;
    createName?: string;
  },
) {
  const project = await ctx.db.query.projects.findFirst({
    where: eq(projects.id, input.projectId),
  });

  if (!project) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" });
  }

  await assertWorkspaceAccess(ctx.db, ctx.userId, project.workspaceId);

  let linearProjectId = input.linearProjectId;

  if (!linearProjectId && input.createName) {
    const client = await getLinearClient(ctx.db, project.workspaceId);

    const integration = await ctx.db
      .select()
      .from(workspaceIntegrations)
      .where(
        and(
          eq(workspaceIntegrations.workspaceId, project.workspaceId),
          eq(workspaceIntegrations.provider, "linear"),
        ),
      )
      .then((rows) => rows[0]);

    const result = await client.createProject({
      name: input.createName,
      teamIds: integration?.linearTeamId ? [integration.linearTeamId] : [],
    });
    const created = await result.project;
    if (!created) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to create Linear project",
      });
    }
    linearProjectId = created.id;
  }

  if (!linearProjectId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Must provide linearProjectId or createName",
    });
  }

  await ctx.db
    .update(projects)
    .set({
      planningProvider: "linear",
      linearProjectId,
    })
    .where(eq(projects.id, input.projectId));

  return { projectId: input.projectId, linearProjectId, planningProvider: "linear" as const };
}

/** Bob rows looked up / inserted per statement. */
const DB_BATCH = 200;

/**
 * Give up well before Cloudflare's 15-minute cron limit. A killed invocation
 * runs no `catch`, so without this the integration keeps showing whatever
 * result an older pass left behind.
 */
const SYNC_BUDGET_MS = 10 * 60 * 1000;

const EXISTING_COLUMNS = {
  id: workItems.id,
  externalId: workItems.externalId,
  status: workItems.status,
  agentTypeOverride: workItems.agentTypeOverride,
  sourceMetadata: workItems.sourceMetadata,
  queueSortOrder: workItems.queueSortOrder,
  updatedAt: workItems.updatedAt,
};

async function loadExistingItems(db: Db, issues: TrackerIssue[]) {
  // Match BOTH external-id formats. Older rows were keyed by the Linear
  // identifier ("GMA-5"); this importer keys by the issue UUID. Checking only
  // the UUID never matches an identifier-keyed row, so every such issue was
  // re-imported and re-worked, producing duplicate PRs (the "GMA-64" /
  // "458f83a2-…" twins).
  const keys = [...new Set(issues.flatMap((i) => [i.id, i.identifier]).filter(Boolean))];
  const load = (batch: string[]) =>
    db
      .select(EXISTING_COLUMNS)
      .from(workItems)
      .where(and(inArray(workItems.externalId, batch), eq(workItems.externalProvider, "linear")));
  const byKey = new Map<string, Awaited<ReturnType<typeof load>>[number]>();
  for (let i = 0; i < keys.length; i += DB_BATCH) {
    for (const row of await load(keys.slice(i, i + DB_BATCH))) {
      if (row.externalId) byKey.set(row.externalId, row);
    }
  }
  return byKey;
}

type ExistingItem =
  Awaited<ReturnType<typeof loadExistingItems>> extends Map<string, infer Row> ? Row : never;

/** Label id → name. null = lookup failed, so label-driven overrides are left alone. */
type LabelNames = Map<string, string> | null;

/** The digest Bob publishes to the tracker is not work for Bob. */
function isBobReport(issue: TrackerIssue): boolean {
  return issue.title === PINNED_TITLE || !!issue.description?.includes(REPORT_MARKER);
}

function labelOverrideOf(issue: TrackerIssue, labelNameById: LabelNames) {
  return labelNameById
    ? agentOverrideFromLabels((issue.labelIds ?? []).map((id) => labelNameById.get(id) ?? ""))
    : null;
}

/** The work item for an open tracker issue Bob has not seen before. */
function newWorkItem(
  issue: TrackerIssue,
  labelNameById: LabelNames,
  owner: { ownerUserId: string; workspaceId: string; projectId: string },
): typeof workItems.$inferInsert {
  const labelOverride = labelOverrideOf(issue, labelNameById);
  return {
    ...owner,
    kind: "task",
    title: (issue.title || "Untitled").slice(0, 256),
    description: issue.description ?? null,
    status: importedStatus(issue.state?.type ?? "backlog"),
    queueSortOrder: queueOrderForPriority(issue.priority),
    externalId: issue.id,
    externalProvider: "linear",
    externalUrl: issue.url,
    // Keyed by the issue UUID; the human identifier (GMA-612) is what
    // Bob's branch names, PR titles and commit trailers carry.
    sourceMetadata: {
      trackerIdentifier: issue.identifier,
      ...(labelOverride ? { agentOverrideSource: "label" } : {}),
    },
    ...(labelOverride ? { agentTypeOverride: labelOverride } : {}),
  };
}

/**
 * Bring an imported item in line with its tracker card: mirror the queue and
 * closure state so a card promoted Backlog→Todo (or closed) reaches Bob.
 * Returns the number of changes written.
 */
async function reconcileWorkItem(
  db: Db,
  tracker: TrackerGraphQL,
  issue: TrackerIssue,
  existing: ExistingItem,
  labelNameById: LabelNames,
  read: TrackerReadOptions,
): Promise<number> {
  const stateType = issue.state?.type ?? "backlog";
  const labelOverride = labelOverrideOf(issue, labelNameById);
  let changes = 0;

  const patch: Partial<typeof workItems.$inferInsert> = {};
  const next = reconcileImportedStatus(existing.status, stateType, {
    resumesReview: readChangesRequested(existing.sourceMetadata)?.pending === true,
  });
  if (next) patch.status = next;

  // Keep dispatch order in step with the tracker's priority so raising
  // a card to Urgent actually moves it up Bob's queue.
  const queueOrder = queueOrderForPriority(issue.priority);
  if (existing.queueSortOrder !== queueOrder) patch.queueSortOrder = queueOrder;

  // Keep the label-driven agent override in sync. Only overrides Bob
  // set FROM a label are cleared when the label goes away — a manual
  // override set in Bob's UI is left alone.
  const meta = { ...existing.sourceMetadata } as Record<string, unknown>;
  const fromLabel = meta.agentOverrideSource === "label";
  if (labelOverride && existing.agentTypeOverride !== labelOverride) {
    patch.agentTypeOverride = labelOverride;
    patch.sourceMetadata = { ...meta, agentOverrideSource: "label" };
  } else if (labelNameById && !labelOverride && fromLabel && existing.agentTypeOverride) {
    patch.agentTypeOverride = null;
    const { agentOverrideSource: _dropped, ...rest } = meta;
    patch.sourceMetadata = rest;
  }

  if (Object.keys(patch).length) {
    // Bob may have claimed this item since it was read. Only write over the
    // status the decision was based on; the next pass picks up anything
    // skipped here.
    const written = await db
      .update(workItems)
      .set(patch)
      .where(and(eq(workItems.id, existing.id), eq(workItems.status, existing.status)))
      .returning({ id: workItems.id });
    changes += written.length;
  }

  // Backstop for a missed Comment webhook: Bob handed this over for
  // review, but the tracker moved it back to a non-review "started"
  // state — the reviewer requested changes. Find their note and resume.
  if (
    existing.status === "in_review" &&
    stateType === "started" &&
    !/review/i.test(issue.state?.name ?? "")
  ) {
    const lastReady = meta.lastReviewRequestAt;
    const request = findChangesRequestComment(
      await readTrackerComments(tracker, issue.id, read),
      typeof lastReady === "string" ? lastReady : null,
    );
    if (request) {
      const applied = await applyChangesRequested(db, {
        issueKeys: [issue.id, issue.identifier],
        commentId: request.id,
        body: request.body,
        source: "sync",
      });
      if (applied.applied) changes++;
    }
  }
  return changes;
}

export interface TrackerIssueSyncResult {
  issue: TrackerIssueDetail;
  workItemId: string;
  project: typeof projects.$inferSelect | null;
  ownerUserId: string;
  created: boolean;
}

/**
 * Bring one tracker issue up to date, by the same rules as the full sync.
 *
 * The webhook uses this. It reads the issue from the tracker rather than
 * trusting the event, so deliveries that arrive late or out of order cannot
 * put an old state back. Returns null when the issue is not Bob's to track:
 * already closed when first seen, one of Bob's own reports, or without a
 * project (the full sync skips those too).
 */
export async function syncTrackerIssue(
  db: Db,
  input: { workspaceId: string; issueId: string },
  opts: {
    /** Asked before an unseen issue is imported; true = already handled. */
    foldInto?: (issue: TrackerIssueDetail, projectId: string) => Promise<boolean>;
  } = {},
): Promise<TrackerIssueSyncResult | null> {
  const tracker = (await getLinearClient(db, input.workspaceId)).client;
  // The sender waits up to 30 s for an answer.
  const read = { timeoutMs: 8_000 };
  const issue = await readTrackerIssue(tracker, input.issueId, read);
  if (!issue || isBobReport(issue)) return null;

  const owner = await db.query.workspaceMembers.findFirst({
    where: eq(workspaceMembers.workspaceId, input.workspaceId),
    columns: { userId: true },
    orderBy: (m, { asc }) => [asc(m.joinedAt)],
  });
  if (!owner) return null;

  const labelNameById = new Map(issue.labels.nodes.map((l) => [l.id, l.name]));
  const rows = await loadExistingItems(db, [issue]);
  const existing = rows.get(issue.id) ?? rows.get(issue.identifier);
  if (existing) {
    await reconcileWorkItem(db, tracker, issue, existing, labelNameById, read);
    return {
      issue,
      workItemId: existing.id,
      project: null,
      ownerUserId: owner.userId,
      created: false,
    };
  }

  if (!issue.project || !isOpenLinearState(issue.state?.type ?? "backlog")) return null;
  const { project } = await ensureLinearProject(db, {
    workspaceId: input.workspaceId,
    linearProjectId: issue.project.id,
    name: issue.project.name,
    autoDispatch: false,
  });
  if (await opts.foldInto?.(issue, project.id)) return null;

  // The full sync, or a second delivery, can import the same issue meanwhile.
  const [item] = await db
    .insert(workItems)
    .values(
      newWorkItem(issue, labelNameById, {
        ownerUserId: owner.userId,
        workspaceId: input.workspaceId,
        projectId: project.id,
      }),
    )
    .onConflictDoNothing()
    .returning({ id: workItems.id });
  return item
    ? { issue, workItemId: item.id, project, ownerUserId: owner.userId, created: true }
    : null;
}

/**
 * Create a Bob project for every Linear project in the workspace, and import
 * each project's existing open issues as work items.
 *
 * Idempotent: re-running only creates what's missing (matched on
 * linearProjectId / externalId). Synced projects default to autoDispatch=false
 * so they're visible on the Board without auto-spawning agent runs.
 */
export async function syncLinearProjects(
  ctx: HandlerContext,
  input: { workspaceId: string; importIssues?: boolean },
  opts: { budgetMs?: number } = {},
) {
  await assertWorkspaceAccess(ctx.db, ctx.userId, input.workspaceId);
  const client = await getLinearClient(ctx.db, input.workspaceId);
  const tracker = client.client;

  const budgetMs = opts.budgetMs ?? SYNC_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  let stage = "reading projects";
  const checkpoint = () => {
    if (Date.now() >= deadline) {
      throw new Error(
        `tracker sync stopped after ${Math.round(budgetMs / 1000)}s while ${stage}`,
      );
    }
  };

  // Owner used as the work-item owner for imported issues.
  const owner = await ctx.db.query.workspaceMembers.findFirst({
    where: eq(workspaceMembers.workspaceId, input.workspaceId),
    columns: { userId: true },
    orderBy: (m, { asc }) => [asc(m.joinedAt)],
  });
  if (!owner) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Workspace has no members" });
  }

  const importIssues = input.importIssues ?? true;

  let projectsCreated = 0;
  let projectsExisting = 0;
  let issuesImported = 0;
  let issuesUpdated = 0;
  let failures = 0;

  const projectIdByTrackerId = new Map<string, string>();
  for (const lp of await readTrackerProjects(tracker, { checkpoint })) {
    checkpoint();
    try {
      const { project, created } = await ensureLinearProject(ctx.db, {
        workspaceId: input.workspaceId,
        linearProjectId: lp.id,
        name: lp.name,
        autoDispatch: false,
      });
      projectIdByTrackerId.set(lp.id, project.id);
      if (created) projectsCreated++;
      else projectsExisting++;
    } catch (err) {
      failures++;
      console.error(`[linear-sync] Failed to sync project ${lp.name}:`, err);
    }
  }

  if (importIssues) {
    // One label lookup per pass: issues carry labelIds, and an `agent:<name>`
    // label pins the agent auto-drain uses for that card (see agentLabel.ts).
    // null = lookup failed: leave overrides alone, rather than reading every
    // card as unlabelled and clearing them.
    let labelNameById: LabelNames = null;
    try {
      const labels = await client.issueLabels({ first: 250 });
      labelNameById = new Map(labels.nodes.map((l) => [l.id, l.name]));
    } catch (err) {
      console.warn("[linear-sync] label lookup failed; agent overrides skipped this pass:", err);
    }

    stage = "reading issues";
    const readFrom = Date.now();
    const issues = (await readTrackerIssues(tracker, { checkpoint })).filter(
      (issue) =>
        issue.project !== null &&
        projectIdByTrackerId.has(issue.project.id) &&
        !isBobReport(issue),
    );
    const existingByKey = await loadExistingItems(ctx.db, issues);

    stage = "updating work items";
    const inserts: (typeof workItems.$inferInsert)[] = [];
    for (const issue of issues) {
      checkpoint();
      const existing = existingByKey.get(issue.id) ?? existingByKey.get(issue.identifier);
      if (!existing) {
        const projectId = issue.project && projectIdByTrackerId.get(issue.project.id);
        if (!projectId || !isOpenLinearState(issue.state?.type ?? "backlog")) continue;
        inserts.push(
          newWorkItem(issue, labelNameById, {
            ownerUserId: owner.userId,
            workspaceId: input.workspaceId,
            projectId,
          }),
        );
        continue;
      }
      // A webhook or Bob itself changed this item after the read began, so
      // this copy of the card may be the older one. The next pass decides.
      if (existing.updatedAt && Date.parse(existing.updatedAt) >= readFrom) continue;
      try {
        issuesUpdated += await reconcileWorkItem(ctx.db, tracker, issue, existing, labelNameById, {
          checkpoint,
        });
      } catch (err) {
        failures++;
        console.error(`[linear-sync] Failed to update ${issue.identifier}:`, err);
      }
    }

    stage = "importing issues";
    for (let i = 0; i < inserts.length; i += DB_BATCH) {
      checkpoint();
      // The webhook can import the same issue while this pass runs.
      const created = await ctx.db
        .insert(workItems)
        .values(inserts.slice(i, i + DB_BATCH))
        .onConflictDoNothing()
        .returning({ id: workItems.id });
      issuesImported += created.length;
    }
  }

  // Record sync-health on the integration so it's visible in-app, not just in
  // cron console logs.
  const syncResult =
    `${projectsCreated} created · ${projectsExisting} existing · ${issuesImported} issues imported · ${issuesUpdated} updated` +
    (failures ? ` · ${failures} failed` : "");
  await ctx.db
    .update(workspaceIntegrations)
    .set({
      lastSyncedAt: new Date().toISOString(),
      lastSyncResult: syncResult,
    })
    .where(linearIntegrationOf(input.workspaceId));

  return {
    projectsCreated,
    projectsExisting,
    issuesImported,
    issuesUpdated,
    // Every page is read now. Kept for clients that still read these fields.
    projectsTruncated: false,
    issuesTruncated: false,
  };
}

function linearIntegrationOf(workspaceId: string) {
  return and(
    eq(workspaceIntegrations.workspaceId, workspaceId),
    eq(workspaceIntegrations.provider, "linear"),
  );
}

/**
 * Cron entry point: sync every enabled integration. One workspace's failure is
 * recorded on that workspace and does not stop the others.
 */
export async function syncAllLinearIntegrations(db: Db): Promise<void> {
  const integrations = await db
    .select({ workspaceId: workspaceIntegrations.workspaceId })
    .from(workspaceIntegrations)
    .where(
      and(eq(workspaceIntegrations.provider, "linear"), eq(workspaceIntegrations.enabled, true)),
    );
  // The integrations share one cron invocation, so they share its budget.
  const budgetMs = Math.floor(SYNC_BUDGET_MS / Math.max(1, integrations.length));

  for (const { workspaceId } of integrations) {
    try {
      const owner = await db.query.workspaceMembers.findFirst({
        where: eq(workspaceMembers.workspaceId, workspaceId),
        columns: { userId: true },
        orderBy: (m, { asc }) => [asc(m.joinedAt)],
      });
      if (!owner) continue;
      const r = await syncLinearProjects(
        { db, userId: owner.userId },
        { workspaceId, importIssues: true },
        { budgetMs },
      );
      console.log(
        `[linear-sync] ws=${workspaceId} projectsCreated=${r.projectsCreated} projectsExisting=${r.projectsExisting} issuesImported=${r.issuesImported} issuesUpdated=${r.issuesUpdated}`,
      );
    } catch (err) {
      console.error(`[linear-sync] failed: ws=${workspaceId}`, err);
      // Persist the failure where the Settings UI can show it. Leave
      // lastSyncedAt alone — its age is what the staleness alert measures.
      const msg = err instanceof Error ? err.message : String(err);
      await db
        .update(workspaceIntegrations)
        .set({ lastSyncResult: `error: ${msg.trim()}`.slice(0, 500) })
        .where(linearIntegrationOf(workspaceId))
        .catch(() => undefined);
    }
  }
}
