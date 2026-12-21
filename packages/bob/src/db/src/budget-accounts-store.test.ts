import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { PgliteDbHandle } from "./client-pglite.js";
import { makePgliteDb } from "./client-pglite.js";
import { applyMigrations, noop } from "./migrate.js";
import {
  applyBudgetRetention,
  readBudgetStateRows,
  recordAccountEvents,
  recordAccountStates,
  recordMeterSamples,
  recordPollerMeterSamples,
  upsertBobSessions,
  upsertBudgetAccounts,
  upsertSessionLinks,
  upsertUsageBuckets,
  type UsageBucketInput,
} from "./budget-store.js";
import { readAccountEvents, readAccountQuotaHistory, readAccountsOverview, readAccountTopRuns, readAccountUsage } from "./budget-accounts-store.js";

// Migration 0048 and the provider-account reads and writes, against PGlite.

const DRIZZLE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const WS = "4b0f8e5e-3a5c-4a52-9a7a-5d1d6c0b9f01";
const OTHER = "9d1f2b3c-4a5d-4e6f-8a7b-0c1d2e3f4a5b";
const HOST = "labnuc";
const IDX = "0123456789abcdef";

const tokens = (n: number) => ({ input: n, output: n * 2, reasoning: 0, cacheRead: n * 10, cacheCreation: 1, total: n * 13 + 1 });
function bucket(over: Partial<UsageBucketInput> = {}): UsageBucketInput {
  return { hour: "2026-12-20T10:00:00.000Z", authIndex: IDX, provider: "claude", model: "claude-opus-5-5", source: "bob", requests: 4, failed: 1, tokens: tokens(100), ...over };
}

describe("provider accounts store", () => {
  let handle: PgliteDbHandle;
  let dir: string;

  beforeEach(async () => {
    handle = await makePgliteDb({ dataDir: ":memory:", bootstrap: false });
    dir = mkdtempSync(join(tmpdir(), "bob-accounts-migration-"));
    for (const filename of ["0038_budget_telemetry.sql", "0039_budget_governor.sql", "0040_budget_session_links.sql", "0048_provider_accounts.sql"]) {
      writeFileSync(join(dir, filename), readFileSync(join(DRIZZLE_DIR, filename), "utf8"));
    }
    await applyMigrations({ client: handle.client, migrationsDir: dir, log: noop });
  });

  afterEach(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("0048 is additive and adds no column that could hold a key, an email or a token", async () => {
    const result = await handle.db.execute(sql`
      select table_name, column_name from information_schema.columns
      where table_name in ('budget_account_events', 'budget_usage_daily', 'budget_usage_ledger', 'budget_meter_samples', 'budget_accounts')`);
    const names = result.rows.map((row) => String(row.column_name));
    for (const banned of ["api_key", "email", "client_ip", "user_agent", "token", "access_token", "refresh_token"]) {
      expect(names).not.toContain(banned);
    }
    expect(names).toEqual(expect.arrayContaining(["latency_ms_sum", "latency_histogram", "source", "state", "kind", "actor"]));
    // The wider source check: server is accepted, anything else still refused.
    await expect(upsertUsageBuckets(handle.db, { workspaceId: WS, hostId: HOST, buckets: [bucket({ source: "server" })] })).resolves.toBe(1);
    await expect(handle.db.execute(sql`insert into budget_usage_ledger (workspace_id, host_id, hour, auth_index, provider, model, source) values (${WS}, 'h', now(), 'x', 'claude', 'm', 'someone')`)).rejects.toThrow();
  });

  it("keeps latency as running totals: a resend never shrinks the sum or a bucket", async () => {
    await upsertUsageBuckets(handle.db, { workspaceId: WS, hostId: HOST, buckets: [bucket({ latency: { sumMs: 9_000, histogram: [1, 2, 1] } })] });
    await upsertUsageBuckets(handle.db, { workspaceId: WS, hostId: HOST, buckets: [bucket({ latency: { sumMs: 8_000, histogram: [0, 3] } })] });
    const rows = await handle.db.execute(sql`select latency_ms_sum, latency_histogram from budget_usage_ledger`);
    expect(rows.rows).toEqual([{ latency_ms_sum: 9_000, latency_histogram: [1, 3, 1] }]);
  });

  it("stores poller readings once, as source poller, and the read model carries the source", async () => {
    const sample = { accountId: "claude-a.json", authIndex: IDX, provider: "claude", window: "weekly", windowMinutes: 10_080, usedPercent: 41, resetsAt: "2026-12-22T09:00:00.000Z", observedAt: "2026-12-20T10:05:00.000Z" };
    expect(await recordPollerMeterSamples(handle.db, { workspaceId: WS, hostId: HOST, samples: [sample, sample] })).toBe(2);
    await recordPollerMeterSamples(handle.db, { workspaceId: WS, hostId: HOST, samples: [sample] });
    await recordMeterSamples(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      accounts: [{ id: "claude-a.json", provider: "claude", ref: { authIndex: IDX }, meters: [{ window: "weekly", usedPercent: 40, observedAt: "2026-12-20T10:00:00.000Z" }] }],
    });
    const state = await readBudgetStateRows(handle.db, { now: new Date("2026-12-20T11:00:00Z") });
    expect(state.meters.map((m) => [m.source, m.usedPercent])).toEqual([
      ["header", 40],
      ["poller", 41],
    ]);
  });

  it("records one event per transition and none on a repeat heartbeat", async () => {
    // A row written before history existed has no state: it becomes the baseline silently.
    await upsertBudgetAccounts(handle.db, { workspaceId: WS, hostId: HOST, accounts: [{ id: "old", provider: "codex", label: "o", status: "ready" }] });
    const diff = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      before.status === after.status ? [] : [{ kind: "status", before: { status: before.status }, after: { status: after.status } }];
    const beat = (status: string) =>
      recordAccountStates(handle.db, {
        workspaceId: WS,
        hostId: HOST,
        diff,
        accounts: [
          { id: "claude-a.json", provider: "claude", label: "a", status, ref: { authIndex: IDX }, state: { status } },
          { id: "old", provider: "codex", label: "o", status: "ready", state: { status: "ready" } },
        ],
      });
    expect(await beat("ready")).toMatchObject({ accounts: 2, events: 1 });
    expect(await beat("ready")).toMatchObject({ accounts: 2, events: 0, recorded: [] });
    expect(await beat("error")).toMatchObject({ accounts: 2, events: 1 });
    const events = await readAccountEvents(handle.db, { workspaceIds: [WS] });
    expect(events.map((e) => [e.kind, e.authIndex, e.before, e.after])).toEqual([
      ["status", IDX, { status: "ready" }, { status: "error" }],
      ["added", IDX, null, { status: "ready" }],
    ]);
  });

  it("stores the settled state and returns the events it wrote", async () => {
    // Settling keeps the highest band seen, as quota hysteresis does.
    const settle = (before: Record<string, unknown>, after: Record<string, unknown>) => ({ ...after, band: Math.max(Number(before.band ?? 0), Number(after.band ?? 0)) });
    const diff = (before: Record<string, unknown>, after: Record<string, unknown>) =>
      Number(after.band) > Number(before.band ?? 0) ? [{ kind: "quota_threshold", after: { band: after.band } }] : [];
    const beat = (band: number) =>
      recordAccountStates(handle.db, {
        workspaceId: WS,
        hostId: HOST,
        diff,
        settle,
        accounts: [{ id: "s.json", provider: "claude", label: "s", status: "ready", ref: { authIndex: IDX }, state: { status: "ready", band } }],
      });
    await beat(80);
    const crossed = await beat(95);
    expect(crossed.recorded.map((e) => [e.kind, e.authIndex, e.after])).toEqual([["quota_threshold", IDX, { band: 95 }]]);
    // 90 settles to the stored 95, so reading 95 again is no new crossing.
    expect((await beat(90)).events).toBe(0);
    expect((await beat(95)).events).toBe(0);
  });

  it("pages account history newest first and keeps workspaces apart", async () => {
    for (let i = 0; i < 3; i += 1) {
      await recordAccountEvents(handle.db, [{ workspaceId: WS, hostId: HOST, authIndex: IDX, provider: "claude", kind: "control", actor: "user-1", after: { action: "refresh", ok: true }, detail: `n${i}` }]);
    }
    await recordAccountEvents(handle.db, [{ workspaceId: OTHER, hostId: HOST, authIndex: IDX, provider: "claude", kind: "control", detail: "other" }]);
    const first = await readAccountEvents(handle.db, { workspaceIds: [WS], authIndex: IDX, limit: 2 });
    expect(first.map((e) => e.detail)).toEqual(["n2", "n1"]);
    const next = await readAccountEvents(handle.db, { workspaceIds: [WS], authIndex: IDX, beforeId: first.at(-1)?.id });
    expect(next.map((e) => e.detail)).toEqual(["n0"]);
    expect(first[0]).toMatchObject({ actor: "user-1", after: { action: "refresh", ok: true } });
  });

  it("rolls hourly rows older than 90 days into daily rows whose totals equal the hourly totals", async () => {
    const now = new Date("2026-12-20T12:00:00Z");
    // 2026-09-20 is 91 days before 2026-12-20: rolled up. 2026-09-21 is the cutoff day: kept.
    const old: UsageBucketInput[] = [
      bucket({ hour: "2026-09-20T01:00:00.000Z", requests: 3, failed: 1, tokens: tokens(10), latency: { sumMs: 3_000, histogram: [1, 2] } }),
      bucket({ hour: "2026-09-20T05:00:00.000Z", requests: 5, failed: 0, tokens: tokens(20), latency: { sumMs: 7_000, histogram: [0, 4, 1] } }),
      bucket({ hour: "2026-09-20T05:00:00.000Z", source: "interactive", requests: 2, tokens: tokens(5) }),
      bucket({ hour: "2026-09-19T23:00:00.000Z", model: "claude-sonnet-5", requests: 1, tokens: tokens(1) }),
    ];
    const kept = bucket({ hour: "2026-09-21T00:00:00.000Z", requests: 7 });
    await upsertUsageBuckets(handle.db, { workspaceId: WS, hostId: HOST, buckets: [...old, kept] });
    const hourlyTotals = await handle.db.execute(sql`
      select sum(requests)::int as requests, sum(failed)::int as failed, sum(total_tokens)::int as total, sum(latency_ms_sum)::int as latency
      from budget_usage_ledger where hour < '2026-09-21T00:00:00Z'`);

    await recordPollerMeterSamples(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      samples: [
        { accountId: "a", authIndex: IDX, provider: "claude", window: "weekly", usedPercent: 1, observedAt: "2026-09-01T00:00:00.000Z" },
        { accountId: "a", authIndex: IDX, provider: "claude", window: "weekly", usedPercent: 2, observedAt: "2026-12-01T00:00:00.000Z" },
      ],
    });

    const result = await applyBudgetRetention(handle.db, { now });
    expect(result).toEqual({ days: ["2026-09-19", "2026-09-20"], hourlyRowsRolledUp: 4, dailyRowsWritten: 3, meterSamplesDeleted: 1 });

    const dailyTotals = await handle.db.execute(sql`
      select sum(requests)::int as requests, sum(failed)::int as failed, sum(total_tokens)::int as total, sum(latency_ms_sum)::int as latency
      from budget_usage_daily`);
    expect(dailyTotals.rows).toEqual(hourlyTotals.rows);
    const histogram = await handle.db.execute(sql`select latency_histogram from budget_usage_daily where day = '2026-09-20' and source = 'bob'`);
    expect(histogram.rows).toEqual([{ latency_histogram: [1, 6, 1] }]);
    const left = await handle.db.execute(sql`select hour from budget_usage_ledger`);
    expect(left.rows).toHaveLength(1);
    const samples = await handle.db.execute(sql`select used_percent from budget_meter_samples`);
    expect(samples.rows).toEqual([{ used_percent: 2 }]);

    // Idempotent: nothing left to roll, so a second run changes nothing.
    expect(await applyBudgetRetention(handle.db, { now })).toEqual({ days: [], hourlyRowsRolledUp: 0, dailyRowsWritten: 0, meterSamplesDeleted: 0 });

    // Daily rows count in usage by day and by model, alongside the hourly rows.
    const byDay = await readAccountUsage(handle.db, { workspaceIds: [WS], since: new Date("2026-09-01T00:00:00Z"), by: "day" });
    expect(byDay.map((r) => [r.key, r.requests])).toEqual([
      ["2026-09-19", 1],
      ["2026-09-20", 10],
      ["2026-09-21", 7],
    ]);
  });

  it("groups usage by model, caller and hour with summed latency histograms", async () => {
    await upsertUsageBuckets(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      buckets: [
        bucket({ latency: { sumMs: 2_000, histogram: [1, 1] } }),
        bucket({ source: "server", requests: 2, failed: 0, latency: { sumMs: 1_000, histogram: [2] } }),
        bucket({ hour: "2026-12-20T11:00:00.000Z", model: "claude-sonnet-5", source: "interactive", requests: 6, failed: 0 }),
        bucket({ authIndex: "ffffffffffffffff", requests: 50 }),
      ],
    });
    await upsertUsageBuckets(handle.db, { workspaceId: OTHER, hostId: HOST, buckets: [bucket({ requests: 99 })] });
    const since = new Date("2026-12-20T00:00:00Z");
    const byCaller = await readAccountUsage(handle.db, { workspaceIds: [WS], since, by: "caller", authIndex: IDX });
    expect(Object.fromEntries(byCaller.map((r) => [r.key, r.requests]))).toEqual({ bob: 4, server: 2, interactive: 6 });
    expect(byCaller.find((r) => r.key === "bob")?.latencyHistogram).toEqual([1, 1]);
    const byModel = await readAccountUsage(handle.db, { workspaceIds: [WS], since, by: "model", authIndex: IDX });
    expect(byModel.map((r) => [r.key, r.requests])).toEqual([
      ["claude-opus-5-5", 6],
      ["claude-sonnet-5", 6],
    ]);
    expect(byModel[0]?.latencyHistogram).toEqual([3, 1]);
    const byHour = await readAccountUsage(handle.db, { workspaceIds: [WS], since, by: "hour", authIndex: IDX });
    expect(byHour.map((r) => [r.key, r.requests])).toEqual([
      ["2026-12-20T10:00:00Z", 6],
      ["2026-12-20T11:00:00Z", 6],
    ]);
  });

  it("reads the newest reading per account and window from either source, and hourly quota history", async () => {
    const now = new Date("2026-12-20T12:00:00Z");
    await upsertBudgetAccounts(handle.db, { workspaceId: WS, hostId: HOST, accounts: [{ id: "claude-a.json", provider: "claude", label: "a", status: "ready", ref: { authIndex: IDX } }] });
    await recordMeterSamples(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      accounts: [{ id: "claude-a.json", provider: "claude", ref: { authIndex: IDX }, meters: [{ window: "weekly", usedPercent: 30, observedAt: "2026-12-20T09:00:00.000Z" }, { window: "5h", usedPercent: 60, observedAt: "2026-12-20T09:00:00.000Z" }] }],
    });
    await recordPollerMeterSamples(handle.db, {
      workspaceId: WS,
      hostId: HOST,
      samples: [
        { accountId: "claude-a.json", authIndex: IDX, provider: "claude", window: "weekly", usedPercent: 33, observedAt: "2026-12-20T11:55:00.000Z" },
        { accountId: "claude-a.json", authIndex: IDX, provider: "claude", window: "weekly", usedPercent: 32, observedAt: "2026-12-20T11:50:00.000Z" },
      ],
    });
    const overview = await readAccountsOverview(handle.db, { workspaceIds: [WS], now });
    expect(overview.accounts.map((a) => a.accountId)).toEqual(["claude-a.json"]);
    expect(overview.meters.map((m) => [m.windowName, m.usedPercent, m.source]).sort()).toEqual([
      ["5h", 60, "header"],
      ["weekly", 33, "poller"],
    ]);
    const hourly = await readAccountQuotaHistory(handle.db, { workspaceIds: [WS], authIndex: IDX, since: new Date("2026-12-19T00:00:00Z"), window: "weekly", hourly: true });
    expect(hourly.map((p) => [p.observedAt.toISOString(), p.usedPercent])).toEqual([
      ["2026-12-20T09:00:00.000Z", 30],
      ["2026-12-20T11:55:00.000Z", 33],
    ]);
    const raw = await readAccountQuotaHistory(handle.db, { workspaceIds: [WS], authIndex: IDX, since: new Date("2026-12-19T00:00:00Z"), window: "weekly" });
    expect(raw.map((p) => p.source)).toEqual(["header", "poller", "poller"]);
  });

  it("lists the Bob runs an account served, most tokens first", async () => {
    const session = (sessionId: string, total: number) => ({
      sessionId,
      authIndex: IDX,
      provider: "claude",
      model: "claude-opus-5-5",
      requests: 2,
      failed: 0,
      tokens: { ...tokens(0), total },
      firstAt: "2026-12-20T10:00:00.000Z",
      lastAt: "2026-12-20T10:30:00.000Z",
    });
    await upsertBobSessions(handle.db, { workspaceId: WS, hostId: HOST, sessions: [session("n-1", 100), session("n-2", 900), { ...session("n-3", 5), authIndex: "other" }] });
    await upsertSessionLinks(handle.db, {
      workspaceId: WS,
      links: [
        { nativeSessionId: "n-1", bobSessionId: "run-a", linkedAt: "2026-12-20T10:00:00Z" },
        { nativeSessionId: "n-2", bobSessionId: "run-b", linkedAt: "2026-12-20T10:00:00Z" },
        { nativeSessionId: "n-3", bobSessionId: "run-c", linkedAt: "2026-12-20T10:00:00Z" },
      ],
    });
    const runs = await readAccountTopRuns(handle.db, { workspaceIds: [WS], authIndex: IDX, since: new Date("2026-12-20T00:00:00Z") });
    expect(runs.map((r) => [r.bobSessionId, r.totalTokens, r.models])).toEqual([
      ["run-b", 900, ["claude-opus-5-5"]],
      ["run-a", 100, ["claude-opus-5-5"]],
    ]);
    expect(await readAccountTopRuns(handle.db, { workspaceIds: [OTHER], authIndex: IDX, since: new Date(0) })).toEqual([]);
  });
});
