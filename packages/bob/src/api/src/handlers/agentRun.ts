/**
 * AgentRun handler functions — pure business logic extracted from the tRPC
 * agentRun router.
 *
 * Phase 7B-4D-beta Task 2.
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, readRunProxyUsage } from "@bob/db";
import type { Db } from "@bob/db/client";
import { agentRuns, workItems, workspaceMembers } from "@bob/db/schema";

import type { HandlerContext } from "./context.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function assertWorkspaceAccess(
  db: Db,
  userId: string,
  workspaceId: string,
) {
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

async function loadAccessibleWorkItem(
  db: Db,
  userId: string,
  workItemId: string,
) {
  const workItem = await db.query.workItems.findFirst({
    where: eq(workItems.id, workItemId),
    columns: { id: true, workspaceId: true },
  });

  if (!workItem?.workspaceId) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }

  await assertWorkspaceAccess(db, userId, workItem.workspaceId);
  return workItem;
}

// ---------------------------------------------------------------------------
// Handler functions
// ---------------------------------------------------------------------------

export async function agentRunGet(
  ctx: HandlerContext,
  input: { runId: string },
) {
  const run = await ctx.db.query.agentRuns.findFirst({
    where: eq(agentRuns.id, input.runId),
    with: { artifacts: true, session: { columns: { id: true, title: true, status: true } } },
  });

  if (!run?.workspaceId) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }

  await assertWorkspaceAccess(ctx.db, ctx.userId, run.workspaceId);
  return run;
}

/**
 * Which inference-proxy accounts served a run, with the tokens each spent.
 * Built from the proxy's own usage records, linked to the run's session by the
 * runner; an empty list means the run did not go through the proxy, or its
 * usage has not been collected yet. Labels are the masked account names the
 * runner reports — never an address.
 */
export async function agentRunProxyUsage(
  ctx: HandlerContext,
  input: { runId: string },
) {
  const run = await ctx.db.query.agentRuns.findFirst({
    where: eq(agentRuns.id, input.runId),
    columns: { id: true, workspaceId: true, sessionId: true },
  });
  if (!run?.workspaceId) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
  await assertWorkspaceAccess(ctx.db, ctx.userId, run.workspaceId);
  if (!run.sessionId) return { runId: run.id, served: [] };

  const rows = await readRunProxyUsage(ctx.db, { workspaceId: run.workspaceId, bobSessionId: run.sessionId });
  return {
    runId: run.id,
    served: rows.map((row) => ({
      provider: row.provider,
      model: row.model,
      account: row.accountLabel ?? `account ${row.authIndex.slice(0, 8)}`,
      authIndex: row.authIndex,
      requests: row.requests,
      failed: row.failed,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheCreationTokens: row.cacheCreationTokens,
      totalTokens: row.totalTokens,
      firstAt: row.firstAt.toISOString(),
      lastAt: row.lastAt.toISOString(),
    })),
  };
}

export async function agentRunList(
  ctx: HandlerContext,
  input: { workspaceId: string; limit: number },
) {
  await assertWorkspaceAccess(ctx.db, ctx.userId, input.workspaceId);

  return ctx.db.query.agentRuns.findMany({
    where: eq(agentRuns.workspaceId, input.workspaceId),
    with: { artifacts: true, session: { columns: { title: true } } },
    orderBy: [desc(agentRuns.createdAt)],
    limit: input.limit,
  });
}

export async function agentRunListAll(
  ctx: HandlerContext,
  input: { limit: number },
) {
  const memberships = await ctx.db.query.workspaceMembers.findMany({
    where: eq(workspaceMembers.userId, ctx.userId),
    columns: { workspaceId: true },
  });

  const wsIds = memberships.map((m) => m.workspaceId);
  if (wsIds.length === 0) return [];

  return ctx.db.query.agentRuns.findMany({
    where: inArray(agentRuns.workspaceId, wsIds),
    with: {
      artifacts: true,
      session: { columns: { title: true } },
      workspace: { columns: { id: true, name: true } },
    },
    orderBy: [desc(agentRuns.createdAt)],
    limit: input.limit,
  });
}

export async function agentRunListByWorkItem(
  ctx: HandlerContext,
  input: { workItemId: string; limit: number },
) {
  await loadAccessibleWorkItem(ctx.db, ctx.userId, input.workItemId);

  return ctx.db.query.agentRuns.findMany({
    where: eq(agentRuns.workItemId, input.workItemId),
    with: { artifacts: true },
    orderBy: [desc(agentRuns.createdAt)],
    limit: input.limit,
  });
}
