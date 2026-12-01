import type { RouterRecord } from "@trpc/server/unstable-core-do-not-import";
import { z } from "zod";

import { eq, and, gt, sql } from "@gmacko/ooda/db";
import { runnerDevice, runnerSession, sessionEvent } from "@gmacko/ooda/db/schema";

import {
  DISPATCH_OPTIONS_EVENT,
  DispatchOptionsSchema,
} from "../../runner-protocol/dispatch-options";
import { authedProcedure, publicProcedure, runnerProcedure } from "../trpc";
import {
  finishSession,
  notifySessionCallbacks,
  TERMINAL_STATUSES,
} from "./session-callback";

// Per-adapter credential health map reported by the runner, e.g.
// { claude: { status: "EXPIRED", detail: "OAuth session expired" }, grok: { status: "OK" } }
const credHealthSchema = z.record(
  z.string(),
  z.object({ status: z.string(), detail: z.string().optional() }),
);

export function buildStaleRunnerSessionPredicate(cutoff: Date) {
  // Hyperdrive cannot serialize a Date bound through an untyped SQL
  // expression reliably: it forwards Date.toString(), which Postgres rejects
  // as timestamptz. Normalize the boundary and cast it explicitly.
  return sql`${runnerSession.status}::text in ('pending', 'running')
    and coalesce(${runnerSession.startedAt}, ${runnerSession.createdAt})
      < ${cutoff.toISOString()}::timestamptz`;
}

export const runnerRouter = {
  register: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/register", tags: ["runner"], protect: true } })
    .input(
      z.object({
        name: z.string(),
        hostname: z.string().optional(),
        capabilities: z.array(z.string()).default([]),
        // Per-adapter credential health from the runner host's
        // `adapter-cred-health --json`. Optional so older runners still register.
        credHealth: credHealthSchema.optional(),
        credHealthOk: z.boolean().optional(),
      }),
    )
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      const credFields =
        input.credHealth !== undefined
          ? {
              credHealth: input.credHealth,
              credHealthOk: input.credHealthOk ?? null,
              credHealthAt: new Date(),
            }
          : {};
      // Upsert by name — avoid creating duplicate devices on runner restart
      const existing = await ctx.db.query.runnerDevice.findFirst({
        where: eq(runnerDevice.name, input.name),
      });
      if (existing) {
        return ctx.db
          .update(runnerDevice)
          .set({
            hostname: input.hostname,
            capabilities: input.capabilities,
            lastHeartbeatAt: new Date(),
            status: "online",
            ...credFields,
          })
          .where(eq(runnerDevice.id, existing.id))
          .returning();
      }
      return ctx.db
        .insert(runnerDevice)
        .values({
          name: input.name,
          hostname: input.hostname,
          capabilities: input.capabilities,
          lastHeartbeatAt: new Date(),
          ...credFields,
        })
        .returning();
    }),

  heartbeat: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/heartbeat", tags: ["runner"], protect: true } })
    .input(
      z.object({
        runnerId: z.string(),
        credHealth: credHealthSchema.optional(),
        credHealthOk: z.boolean().optional(),
      }),
    )
    .output(z.any())
    .mutation(({ ctx, input }) => {
      return ctx.db
        .update(runnerDevice)
        .set({
          lastHeartbeatAt: new Date(),
          status: "online",
          ...(input.credHealth !== undefined
            ? {
                credHealth: input.credHealth,
                credHealthOk: input.credHealthOk ?? null,
                credHealthAt: new Date(),
              }
            : {}),
        })
        .where(eq(runnerDevice.id, input.runnerId))
        .returning();
    }),

  listDevices: publicProcedure
    .meta({ openapi: { method: "GET", path: "/api/runner/devices", tags: ["runner"] } })
    .output(z.any())
    .query(({ ctx }) => {
    return ctx.db.query.runnerDevice.findMany();
  }),

  createSession: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/sessions", tags: ["runner"], protect: true } })
    .input(
      z.object({
        threadId: z.string(),
        runnerId: z.string(),
        adapterId: z.string(),
        toolProfileId: z.string(),
        comparisonId: z.string().optional(),
      }),
    )
    .output(z.any())
    .mutation(({ ctx, input }) => {
      return ctx.db
        .insert(runnerSession)
        .values(input)
        .returning();
    }),

  listSessions: publicProcedure
    .meta({ openapi: { method: "GET", path: "/api/runner/sessions", tags: ["runner"] } })
    .input(z.object({ threadId: z.string() }))
    .output(z.any())
    .query(({ ctx, input }) => {
      return ctx.db.query.runnerSession.findMany({
        where: eq(runnerSession.threadId, input.threadId),
      });
    }),

  listSessionsByRunner: publicProcedure
    .meta({ openapi: { method: "GET", path: "/api/runner/sessions/by-runner", tags: ["runner"] } })
    .input(z.object({ runnerId: z.string() }))
    .output(z.any())
    .query(({ ctx, input }) => {
      // Active sessions only. The runner polls this every 2s to find work
      // (pending to claim, running to monitor); terminal sessions are handled
      // by the reaper. Returning ALL sessions made this O(total sessions) and,
      // combined with the per-session getSessionEvents loop, let poll ticks
      // pile up — ~2.6M rows pinned by suspended iterators, and the runner
      // OOM'd every few hours.
      return ctx.db.query.runnerSession.findMany({
        where: and(
          eq(runnerSession.runnerId, input.runnerId),
          sql`${runnerSession.status}::text in ('pending', 'running')`,
        ),
      });
    }),

  sendPrompt: authedProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/send-prompt", tags: ["runner"], protect: true } })
    .input(
      z.object({
        threadId: z.string(),
        runnerId: z.string(),
        adapterId: z.string(),
        toolProfileId: z.string(),
        prompt: z.string().min(1),
        // Per-session model and reasoning effort, both optional and additive:
        // a dispatcher that sends neither gets exactly today's session.
        model: z.string().trim().min(1).max(128).optional(),
        reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
        // Images attached to the prompt (vision). Base64 (no data: prefix).
        images: z
          .array(
            z.object({
              mimeType: z.string().max(64),
              dataBase64: z.string(),
            }),
          )
          .max(6)
          .optional(),
        // BOB-129: permission mode, completion callback and links back to
        // the caller. Optional; stored as a dispatch_options event.
        ...DispatchOptionsSchema.shape,
      }),
    )
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      // Create session record
      const [session] = await ctx.db
        .insert(runnerSession)
        .values({
          threadId: input.threadId,
          runnerId: input.runnerId,
          adapterId: input.adapterId,
          toolProfileId: input.toolProfileId,
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          status: "pending",
        })
        .returning();

      // Store the prompt as the first event; images as a sibling event so the
      // runner can attach them to the first message (see executeSession).
      if (session) {
        await ctx.db.insert(sessionEvent).values({
          sessionId: session.id,
          type: "prompt",
          content: input.prompt,
        });
        if (input.images && input.images.length > 0) {
          await ctx.db.insert(sessionEvent).values({
            sessionId: session.id,
            type: "prompt_images",
            content: JSON.stringify(input.images),
          });
        }
        const options = {
          ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
          ...(input.callback ? { callback: input.callback } : {}),
          ...(input.links?.length ? { links: input.links } : {}),
        };
        if (Object.keys(options).length > 0) {
          await ctx.db.insert(sessionEvent).values({
            sessionId: session.id,
            type: DISPATCH_OPTIONS_EVENT,
            content: JSON.stringify(options),
          });
        }
      }

      return session;
    }),

  getSessionEvents: publicProcedure
    .meta({ openapi: { method: "GET", path: "/api/runner/session-events", tags: ["runner"] } })
    .input(
      z.object({
        sessionId: z.string(),
        afterId: z.string().optional(),
      }),
    )
    .output(z.any())
    .query(async ({ ctx, input }) => {
      // Build WHERE conditions
      const conditions = [eq(sessionEvent.sessionId, input.sessionId)];

      // If afterId, find its createdAt and filter in SQL
      if (input.afterId) {
        const afterEvent = await ctx.db.query.sessionEvent.findFirst({
          where: eq(sessionEvent.id, input.afterId),
        });
        if (afterEvent?.createdAt) {
          conditions.push(gt(sessionEvent.createdAt, afterEvent.createdAt));
        }
      }

      return ctx.db.query.sessionEvent.findMany({
        where: and(...conditions),
        orderBy: sessionEvent.createdAt,
      });
    }),

  pushSessionEvent: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/session-events", tags: ["runner"], protect: true } })
    .input(
      z.object({
        sessionId: z.string(),
        type: z.string(),
        content: z.string(),
      }),
    )
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      const [event] = await ctx.db
        .insert(sessionEvent)
        .values(input)
        .returning();
      return event;
    }),

  claimSession: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/claim-session", tags: ["runner"], protect: true } })
    .input(z.object({ sessionId: z.string() }))
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      // Atomically claim: UPDATE WHERE status='pending' ensures only one caller wins
      const [claimed] = await ctx.db
        .update(runnerSession)
        .set({ status: "running", startedAt: new Date() })
        .where(
          and(
            eq(runnerSession.id, input.sessionId),
            eq(runnerSession.status, "pending"),
          ),
        )
        .returning();
      return claimed ?? null;
    }),

  updateSessionStatus: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/update-session-status", tags: ["runner"], protect: true } })
    .input(
      z.object({
        sessionId: z.string(),
        status: z.enum(["pending", "running", "completed", "failed", "cancelled"]),
        exitCode: z.number().optional(),
      }),
    )
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      // A terminal status is set once (BOB-129): a repeat report or a reaper
      // race leaves the first outcome, and only the transition notifies the
      // dispatcher's callback.
      const terminal = TERMINAL_STATUSES.find((s) => s === input.status);
      if (terminal) {
        const finished = await finishSession(ctx.db, {
          sessionId: input.sessionId,
          status: terminal,
          ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
        });
        if (finished) {
          await notifySessionCallbacks(ctx.db, [finished]);
          return [finished];
        }
        return ctx.db
          .select()
          .from(runnerSession)
          .where(eq(runnerSession.id, input.sessionId));
      }
      const updates: Record<string, unknown> = { status: input.status };
      if (input.status === "running") {
        updates.startedAt = new Date();
      }
      if (input.status === "completed" || input.status === "failed") {
        updates.completedAt = new Date();
        if (input.exitCode !== undefined) updates.exitCode = input.exitCode;
      }
      return ctx.db
        .update(runnerSession)
        .set(updates)
        .where(eq(runnerSession.id, input.sessionId))
        .returning();
    }),

  getHealth: publicProcedure
    .meta({ openapi: { method: "GET", path: "/api/runner/health", tags: ["runner"] } })
    .output(z.any())
    .query((): {
    connectorId: string;
    status: "up" | "degraded" | "down" | "unknown";
    rateLimitRemaining: number | undefined;
    lastSuccessAt: string | undefined;
    errorCount: number;
    avgResponseMs: number | undefined;
  }[] => {
    // Static placeholder data until wired to runner's HealthTracker via session event stream
    return [
      {
        connectorId: "reddit",
        status: "up",
        rateLimitRemaining: 87,
        lastSuccessAt: new Date().toISOString(),
        errorCount: 0,
        avgResponseMs: 245,
      },
      {
        connectorId: "hacker-news",
        status: "up",
        rateLimitRemaining: undefined,
        lastSuccessAt: new Date().toISOString(),
        errorCount: 0,
        avgResponseMs: 120,
      },
      {
        connectorId: "crossref",
        status: "degraded",
        rateLimitRemaining: 3,
        lastSuccessAt: new Date(Date.now() - 60_000).toISOString(),
        errorCount: 1,
        avgResponseMs: 890,
      },
      {
        connectorId: "semantic-scholar",
        status: "up",
        rateLimitRemaining: 42,
        lastSuccessAt: new Date().toISOString(),
        errorCount: 0,
        avgResponseMs: 310,
      },
    ];
  }),

  listAdapters: publicProcedure
    .meta({ openapi: { method: "GET", path: "/api/runner/adapters", tags: ["runner"] } })
    .input(z.object({ runnerId: z.string() }))
    .output(z.any())
    .query(async ({ ctx, input }) => {
      const device = await ctx.db.query.runnerDevice.findFirst({
        where: eq(runnerDevice.id, input.runnerId),
      });
      return (device?.capabilities ?? []) as string[];
    }),

  requestPromotion: authedProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/request-promotion", tags: ["runner"], protect: true } })
    .input(
      z.object({
        sessionId: z.string(),
        runnerId: z.string(),
        threadId: z.string(),
        kind: z.enum(["observation", "hypothesis", "action", "reflection", "source-extract"]),
        title: z.string().min(1),
        content: z.string().min(1),
      }),
    )
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      // Store as a pending promotion event
      const [event] = await ctx.db
        .insert(sessionEvent)
        .values({
          sessionId: input.sessionId,
          type: "promote_request",
          content: JSON.stringify({
            kind: input.kind,
            title: input.title,
            content: input.content,
            threadId: input.threadId,
            runnerId: input.runnerId,
          }),
        })
        .returning();
      return event;
    }),

  // Terminalize runner_session rows that never reached a terminal state — the
  // self-healing companion to the manual cleanup. A session stuck in
  // pending/running whose coalesce(startedAt, createdAt) is past a long grace
  // was left behind by a runner that died mid-run (there is no heartbeat
  // column to key off, so age is the only signal — hence a deliberately long
  // default grace of 6h to never reap a legitimately long research/comparison
  // run). Called periodically by the runner process.
  reapStaleSessions: runnerProcedure
    .meta({ openapi: { method: "POST", path: "/api/runner/reap-stale-sessions", tags: ["runner"], protect: true } })
    .input(
      z
        .object({ graceMinutes: z.number().int().positive().default(360) })
        .optional(),
    )
    .output(z.any())
    .mutation(async ({ ctx, input }) => {
      const graceMs = (input?.graceMinutes ?? 360) * 60_000;
      const cutoff = new Date(Date.now() - graceMs);
      const reaped = await ctx.db
        .update(runnerSession)
        .set({ status: "failed", completedAt: new Date() })
        .where(buildStaleRunnerSessionPredicate(cutoff))
        .returning();
      if (reaped.length > 0) {
        console.log(
          `[runner] Reaped ${reaped.length} stale runner_session(s) past ${graceMs / 60_000}m grace`,
        );
        await notifySessionCallbacks(ctx.db, reaped);
      }
      return { reaped: reaped.length, ids: reaped.map((r) => r.id) };
    }),
} satisfies RouterRecord;
