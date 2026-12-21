import type { TRPCRouterRecord } from "@trpc/server";
import { z } from "zod/v4";

import { protectedProcedure } from "../trpc";
import {
  PROXY_CONTROL_ACTIONS,
  PROXY_MANAGE_ACTIONS,
  PROXY_SIGN_IN_STEPS,
  proxyControlSet,
  proxyLogs,
  proxyManage,
  proxySignIn,
} from "../handlers/proxyControl";

export const proxyControlRouter = {
  /**
   * Act on the inference proxy behind the workspace host: refresh, enable,
   * disable, verify, clear the cooldown of, or remove an account, or test the
   * connection. The proxy's answer comes back asynchronously as a
   * `proxy_control_result` frame on the workspace socket, followed by a fresh
   * host snapshot.
   */
  set: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string().uuid(),
        action: z.enum(PROXY_CONTROL_ACTIONS),
        accountId: z.string().min(1).max(256).optional(),
        requestId: z.string().min(8).max(64),
      }),
    )
    .mutation(({ ctx, input }) =>
      proxyControlSet({ db: ctx.db, userId: ctx.session.user.id } as never, input),
    ),
  /**
   * One step of signing an account in to the proxy. The answer comes back in
   * the response, not on the socket: `start` returns the sign-in URL, which is
   * for the caller alone.
   */
  signIn: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string().uuid(),
        requestId: z.string().min(8).max(64),
        step: z.enum(PROXY_SIGN_IN_STEPS),
        provider: z.string().min(1).max(64).optional(),
        accountId: z.string().min(1).max(256).optional(),
        state: z.string().min(1).max(512).optional(),
        redirectUrl: z.string().min(1).max(4096).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      proxySignIn({ db: ctx.db, userId: ctx.session.user.id } as never, input),
    ),
  /**
   * Owner-only proxy management beyond the account buttons, answered to this
   * caller: routing fields, client pools, routing, session bindings, quota and
   * credit history, Codex reset credits. An action name, never a URL or path.
   */
  manage: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string().uuid(),
        requestId: z.string().min(8).max(64),
        action: z.enum(PROXY_MANAGE_ACTIONS),
        accountId: z.string().min(1).max(256).optional(),
        params: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      proxyManage({ db: ctx.db, userId: ctx.session.user.id } as never, input),
    ),
  /** The proxy's recent log lines, redacted on the runner; owner-only. */
  logs: protectedProcedure
    .input(
      z.object({
        workspaceId: z.string().uuid(),
        requestId: z.string().min(8).max(64),
        after: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(300).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      proxyLogs({ db: ctx.db, userId: ctx.session.user.id } as never, input),
    ),
} satisfies TRPCRouterRecord;
