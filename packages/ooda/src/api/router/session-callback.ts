import { and, eq, inArray, sql } from "@gmacko/ooda/db";
import type { db as Database } from "@gmacko/ooda/db/client";
import { runnerSession, sessionEvent } from "@gmacko/ooda/db/schema";

import type { SessionCallbackBody } from "../../runner-protocol/dispatch-options";
import {
  CALLBACK_EVENT,
  DISPATCH_OPTIONS_EVENT,
  parseDispatchOptions,
} from "../../runner-protocol/dispatch-options";

type Db = typeof Database;
export const TERMINAL_STATUSES = ["completed", "failed", "cancelled"] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];
type FinishedSession = typeof runnerSession.$inferSelect;

/**
 * Move a session to a terminal status, once. Returns the row only when this
 * call made the transition, so whatever follows (the callback) runs exactly
 * once even if the runner reports twice or the reaper races it.
 */
export async function finishSession(
  db: Db,
  input: { sessionId: string; status: TerminalStatus; exitCode?: number },
): Promise<FinishedSession | null> {
  const [row] = await db
    .update(runnerSession)
    .set({
      status: input.status,
      completedAt: new Date(),
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
    })
    .where(
      and(
        eq(runnerSession.id, input.sessionId),
        sql`${runnerSession.status}::text in ('pending', 'running')`,
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * POST each finished session's callback URL, if its dispatcher set one, and
 * record the outcome as a `callback` event. Never throws: a callback is a
 * courtesy, and the caller can always read the session itself.
 */
export async function notifySessionCallbacks(
  db: Db,
  sessions: readonly Pick<
    FinishedSession,
    "id" | "threadId" | "status" | "exitCode" | "completedAt"
  >[],
  request: typeof fetch = fetch,
): Promise<void> {
  if (!sessions.length) return;
  try {
    const options = await db
      .select({ sessionId: sessionEvent.sessionId, content: sessionEvent.content })
      .from(sessionEvent)
      .where(
        and(
          inArray(
            sessionEvent.sessionId,
            sessions.map((s) => s.id),
          ),
          eq(sessionEvent.type, DISPATCH_OPTIONS_EVENT),
        ),
      );
    const callbackOf = new Map(
      options.map((row) => [
        row.sessionId,
        parseDispatchOptions(row.content).callback?.url,
      ]),
    );
    await Promise.all(
      sessions.map(async (session) => {
        const url = callbackOf.get(session.id);
        if (!url || session.status === "pending" || session.status === "running")
          return;
        const body: SessionCallbackBody = {
          sessionId: session.id,
          threadId: session.threadId,
          status: session.status,
          exitCode: session.exitCode ?? null,
          completedAt: session.completedAt?.toISOString() ?? null,
        };
        let outcome: Record<string, unknown>;
        try {
          const response = await request(url, {
            method: "POST",
            redirect: "manual",
            signal: AbortSignal.timeout(5_000),
            headers: {
              "content-type": "application/json",
              "user-agent": "ooda-session-callback/1",
              "x-ooda-session-id": session.id,
            },
            body: JSON.stringify(body),
          });
          outcome = { ok: response.ok, status: response.status };
        } catch (error) {
          outcome = {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        await db
          .insert(sessionEvent)
          .values({
            sessionId: session.id,
            type: CALLBACK_EVENT,
            content: JSON.stringify(outcome),
          })
          .catch(() => {});
      }),
    );
  } catch (error) {
    console.warn("[runner] session callbacks failed", error);
  }
}
