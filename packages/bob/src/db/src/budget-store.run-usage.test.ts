import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { PgliteDbHandle } from "./client-pglite.js";
import { makePgliteDb } from "./client-pglite.js";
import { applyMigrations, noop } from "./migrate.js";
import { readRunProxyUsage, upsertBobSessions, upsertBudgetAccounts, upsertSessionLinks } from "./budget-store.js";

// Which proxy accounts served a run: the proxy's sessions, linked to the Bob
// run session by the runner, summed per account and model.

const DRIZZLE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const WS = "4b0f8e5e-3a5c-4a52-9a7a-5d1d6c0b9f01";
const OTHER_WS = "9d1f2b3c-4a5d-4e6f-8a7b-0c1d2e3f4a5b";
const HOST = "hetzner-bob";

const tokens = (n: number) => ({ input: n, output: n * 2, reasoning: 0, cacheRead: n * 10, cacheCreation: 0, total: n * 13 });

function session(sessionId: string, over: Record<string, unknown> = {}) {
  return {
    sessionId,
    authIndex: "a1",
    provider: "claude",
    model: "claude-opus-5-5",
    requests: 2,
    failed: 0,
    tokens: tokens(100),
    firstAt: "2026-12-13T10:00:00.000Z",
    lastAt: "2026-12-13T10:05:00.000Z",
    ...over,
  };
}

describe("readRunProxyUsage", () => {
  let handle: PgliteDbHandle;
  let dir: string;

  beforeEach(async () => {
    handle = await makePgliteDb({ dataDir: ":memory:", bootstrap: false });
    dir = mkdtempSync(join(tmpdir(), "bob-run-usage-migration-"));
    for (const filename of ["0038_budget_telemetry.sql", "0039_budget_governor.sql", "0040_budget_session_links.sql", "0048_provider_accounts.sql"]) {
      writeFileSync(join(dir, filename), readFileSync(join(DRIZZLE_DIR, filename), "utf8"));
    }
    await applyMigrations({ client: handle.client, migrationsDir: dir, log: noop });
  });

  afterEach(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("sums a run's proxy sessions per serving account and model, with the masked label", async () => {
    await upsertBobSessions(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      sessions: [
        session("native-1"),
        // A retry of the same run on the same account.
        session("native-2", { requests: 1, tokens: tokens(10), firstAt: "2026-12-13T10:10:00.000Z", lastAt: "2026-12-13T10:12:00.000Z" }),
        // Same run, failed over to a second account.
        session("native-3", { authIndex: "a2", requests: 4, failed: 1, tokens: tokens(50), firstAt: "2026-12-13T10:20:00.000Z", lastAt: "2026-12-13T10:30:00.000Z" }),
        // Another run entirely.
        session("native-9", { requests: 99, tokens: tokens(999) }),
      ],
    });
    await upsertSessionLinks(handle.db, {
      workspaceId: WS,
      links: [
        { nativeSessionId: "native-1", bobSessionId: "run-session-1", linkedAt: "2026-12-13T10:00:00Z" },
        { nativeSessionId: "native-2", bobSessionId: "run-session-1", linkedAt: "2026-12-13T10:10:00Z" },
        { nativeSessionId: "native-3", bobSessionId: "run-session-1", linkedAt: "2026-12-13T10:20:00Z" },
        { nativeSessionId: "native-9", bobSessionId: "run-session-2", linkedAt: "2026-12-13T10:00:00Z" },
      ],
    });
    await upsertBudgetAccounts(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      accounts: [{ id: "auth-1", provider: "claude", label: "g…@example.com", status: "ready", ref: { authIndex: "a1" } }],
    });

    const rows = await readRunProxyUsage(handle.db, { workspaceId: WS, bobSessionId: "run-session-1" });
    expect(rows.map((r) => [r.authIndex, r.accountLabel, r.requests, r.failed, r.inputTokens, r.outputTokens, r.totalTokens])).toEqual([
      ["a1", "g…@example.com", 3, 0, 110, 220, 1430],
      ["a2", null, 4, 1, 50, 100, 650],
    ]);
    expect(rows[0]?.firstAt.toISOString()).toBe("2026-12-13T10:00:00.000Z");
    expect(rows[0]?.lastAt.toISOString()).toBe("2026-12-13T10:12:00.000Z");
  });

  it("is empty for a run the proxy never saw, and never crosses workspaces", async () => {
    await upsertBobSessions(handle.db, { workspaceId: OTHER_WS, hostId: HOST, sessions: [session("native-1")] });
    await upsertSessionLinks(handle.db, {
      workspaceId: OTHER_WS,
      links: [{ nativeSessionId: "native-1", bobSessionId: "run-session-1", linkedAt: "2026-12-13T10:00:00Z" }],
    });
    expect(await readRunProxyUsage(handle.db, { workspaceId: WS, bobSessionId: "run-session-1" })).toEqual([]);
    expect(await readRunProxyUsage(handle.db, { workspaceId: OTHER_WS, bobSessionId: "nope" })).toEqual([]);
  });
});
