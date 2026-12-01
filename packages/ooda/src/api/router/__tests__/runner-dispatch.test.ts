import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { AuthInstance } from "@gmacko/core/auth";

// See runner.test.ts: a placeholder so importing ../../trpc does not throw.
const DATABASE_URL_PLACEHOLDER = "postgres://localhost/ooda-router-test";
const { setPlaceholder } = vi.hoisted(() => {
  const setPlaceholder = !process.env.DATABASE_URL;
  process.env.DATABASE_URL ??= "postgres://localhost/ooda-router-test";
  return { setPlaceholder };
});
afterAll(() => {
  if (setPlaceholder && process.env.DATABASE_URL === DATABASE_URL_PLACEHOLDER)
    delete process.env.DATABASE_URL;
});

import { runnerRouter } from "../runner";
import { t } from "../../trpc";

const caller = (db: unknown) =>
  t.createCallerFactory(t.router({ runner: runnerRouter }))({
    headers: new Headers({ host: "localhost:3100" }),
    auth: {
      api: {
        getSession: vi.fn().mockResolvedValue({
          user: { id: "u", email: "u@example.com" },
          session: { id: "s" },
        }),
      },
    } as unknown as AuthInstance,
    db,
  } as never);

const SESSION = "33333333-3333-4333-8333-333333333333";
const THREAD = "11111111-1111-4111-8111-111111111111";
const finished = (status: string) => ({
  id: SESSION,
  threadId: THREAD,
  status,
  exitCode: 0,
  completedAt: new Date("2026-12-01T00:00:00Z"),
});

/** A db whose guarded UPDATE returns `transitions` in turn (empty = no transition). */
function fakeDb(opts: {
  transitions?: unknown[][];
  options?: { sessionId: string; content: string }[];
  current?: unknown;
  session?: unknown;
}) {
  const inserted: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const transitions = [...(opts.transitions ?? [])];
  return {
    inserted,
    updates,
    db: {
      insert: vi.fn(() => ({
        values: vi.fn((value: Record<string, unknown>) => {
          inserted.push(value);
          return Object.assign(Promise.resolve(), {
            returning: vi.fn(async () => [opts.session ?? { id: SESSION }]),
          });
        }),
      })),
      update: vi.fn(() => ({
        set: vi.fn((value: Record<string, unknown>) => {
          updates.push(value);
          return {
            where: vi.fn(() => ({
              returning: vi.fn(async () => transitions.shift() ?? []),
            })),
          };
        }),
      })),
      select: vi.fn((columns?: unknown) => ({
        from: vi.fn(() => ({
          where: vi.fn(async () =>
            columns ? (opts.options ?? []) : [opts.current],
          ),
        })),
      })),
    },
  };
}

const prompt = {
  threadId: THREAD,
  runnerId: "22222222-2222-4222-8222-222222222222",
  adapterId: "claude",
  toolProfileId: "default",
  prompt: "Play the build and capture it.",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendPrompt dispatch options (BOB-129)", () => {
  it("stores permission mode, callback and links as one dispatch_options event", async () => {
    const { db, inserted } = fakeDb({});
    await caller(db).runner.sendPrompt({
      ...prompt,
      permissionMode: "skip",
      callback: { url: "https://levelforge.io/api/bob/runs/r1/callback" },
      links: [
        { label: "LevelForge turn 16", url: "https://levelforge.io/projects/p/studio/turns/t" },
      ],
    });
    expect(inserted.find((row) => row.type === "dispatch_options")).toEqual({
      sessionId: SESSION,
      type: "dispatch_options",
      content: JSON.stringify({
        permissionMode: "skip",
        callback: { url: "https://levelforge.io/api/bob/runs/r1/callback" },
        links: [
          { label: "LevelForge turn 16", url: "https://levelforge.io/projects/p/studio/turns/t" },
        ],
      }),
    });
  });

  it("writes no options event for a caller that sets none", async () => {
    const { db, inserted } = fakeDb({});
    await caller(db).runner.sendPrompt(prompt);
    expect(inserted.some((row) => row.type === "dispatch_options")).toBe(false);
  });

  it("refuses a plain-http callback, a credentialed link and too many links", async () => {
    const { db } = fakeDb({});
    await expect(
      caller(db).runner.sendPrompt({
        ...prompt,
        callback: { url: "http://levelforge.io/cb" },
      }),
    ).rejects.toThrow();
    await expect(
      caller(db).runner.sendPrompt({
        ...prompt,
        links: [{ label: "x", url: "https://user:pass@example.com/" }],
      }),
    ).rejects.toThrow();
    await expect(
      caller(db).runner.sendPrompt({
        ...prompt,
        links: Array.from({ length: 5 }, (_, i) => ({
          label: `l${i}`,
          url: `https://example.com/${i}`,
        })),
      }),
    ).rejects.toThrow();
    // SAFETY: deliberately invalid input to exercise the zod boundary.
    await expect(
      caller(db).runner.sendPrompt({ ...prompt, permissionMode: "root" as "skip" }),
    ).rejects.toThrow();
  });
});

describe("terminal status and the completion callback (BOB-129)", () => {
  const options = [
    {
      sessionId: SESSION,
      content: JSON.stringify({ callback: { url: "https://levelforge.io/cb/r1" } }),
    },
  ];

  it("POSTs the callback once, on the transition only", async () => {
    const request = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", request);
    const { db, inserted, updates } = fakeDb({
      transitions: [[finished("completed")], []],
      options,
      current: finished("completed"),
    });
    const runner = caller(db).runner;
    await runner.updateSessionStatus({ sessionId: SESSION, status: "completed", exitCode: 0 });
    // The runner reports again (or failed after a late error): no second callback.
    const again = await runner.updateSessionStatus({ sessionId: SESSION, status: "failed" });
    expect(again).toEqual([finished("completed")]);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://levelforge.io/cb/r1");
    expect(init.redirect).toBe("manual");
    expect(JSON.parse(init.body as string)).toEqual({
      sessionId: SESSION,
      threadId: THREAD,
      status: "completed",
      exitCode: 0,
      completedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(updates[0]).toMatchObject({ status: "completed", exitCode: 0 });
    expect(inserted).toEqual([
      { sessionId: SESSION, type: "callback", content: '{"ok":true,"status":202}' },
    ]);
  });

  it("records a failed callback without failing the status update", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("connect ECONNREFUSED");
      }),
    );
    const { db, inserted } = fakeDb({
      transitions: [[finished("failed")]],
      options,
    });
    await expect(
      caller(db).runner.updateSessionStatus({ sessionId: SESSION, status: "failed" }),
    ).resolves.toEqual([finished("failed")]);
    expect(JSON.parse(inserted[0]!.content as string)).toEqual({
      ok: false,
      error: "connect ECONNREFUSED",
    });
  });

  it("sends nothing for a session without a callback, and leaves running updates alone", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const { db, updates } = fakeDb({ transitions: [[finished("completed")]], options: [] });
    await caller(db).runner.updateSessionStatus({ sessionId: SESSION, status: "completed" });
    expect(request).not.toHaveBeenCalled();
    await caller(db).runner.updateSessionStatus({ sessionId: SESSION, status: "running" });
    expect(updates[1]).toMatchObject({ status: "running" });
  });

  it("calls back for sessions the reaper fails", async () => {
    const request = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", request);
    const { db } = fakeDb({ transitions: [[finished("failed")]], options });
    await expect(caller(db).runner.reapStaleSessions()).resolves.toEqual({
      reaped: 1,
      ids: [SESSION],
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse((request.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).status).toBe("failed");
  });
});
