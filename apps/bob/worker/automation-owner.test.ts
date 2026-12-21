import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  sync: vi.fn(async () => []),
  sweep: vi.fn(),
  drain: vi.fn(async () => ({ items: [] })),
  advance: vi.fn(async () => ({ actions: [] })),
  reconcile: vi.fn(async () => ({ items: [] })),
  review: vi.fn(async () => ({ items: [] })),
  deployments: vi.fn(async () => ({ scanned: 0 })),
}));

vi.mock("@sentry/cloudflare", () => ({ withSentry: (_: unknown, worker: unknown) => worker }));
vi.mock("vinext/server/image-optimization", () => ({}));
vi.mock("vinext/server/app-router-entry", () => ({}));
vi.mock("../src/server/mcp/sdlc", () => ({}));
vi.mock("../src/lib/hermes-notifications", () => ({}));
vi.mock("../src/lib/hermes-proxy", () => ({}));
vi.mock("./lib/otel", () => ({ wrapFetch: vi.fn() }));
vi.mock("./sdlc/routes", () => ({}));
vi.mock("./sdlc/edge-do", () => ({ SdlcEdge: class {} }));
vi.mock("./runtime-env", () => ({
  applyRuntimeIntegrationEnv: vi.fn(),
  getHyperdriveConnectionString: () => ({}),
}));
vi.mock("../src/lib/db-client-lazy", () => ({
  runWithDb: (_: unknown, __: unknown, run: () => Promise<void>) => run(),
}));
const retention = vi.hoisted(() => vi.fn(async () => ({ days: [], hourlyRowsRolledUp: 0, dailyRowsWritten: 0, meterSamplesDeleted: 0 })));
vi.mock("@bob/db", () => ({ and: vi.fn(), eq: vi.fn(), applyBudgetRetention: retention }));
vi.mock("@bob/db/schema", () => ({ workspaceIntegrations: {} }));
vi.mock("@bob/db/client", () => ({
  db: { query: { workspaceIntegrations: { findMany: calls.sync } } },
}));
vi.mock("@bob/api/handlers/orphanReconcileSweep", () => ({ runOrphanReconcileSweep: calls.sweep }));
vi.mock("@bob/api/handlers/autoDrain", () => ({ autoDrainBacklog: calls.drain }));
vi.mock("@bob/api/handlers/advanceChecklist", () => ({ advanceChecklist: calls.advance }));
vi.mock("@bob/api/handlers/reconcileTrackerPullRequests", () => ({ reconcileTrackerPullRequests: calls.reconcile }));
vi.mock("@bob/api/handlers/autoMergeReview", () => ({ autoReviewAndMerge: calls.review }));
vi.mock("@bob/api/handlers/trackDeployments", () => ({ trackDeployments: calls.deployments }));

// The sibling index.js is a different Worker. Exercise the Wrangler entry.
const workerEntry = "./index.ts";
const { default: worker } = await import(workerEntry);

async function tick(owner?: string, flags: Record<string, string> = {}) {
  await worker.scheduled({ scheduledTime: 60_000 }, {
    BOB_AUTOMATION_OWNER: owner,
    BOB_AUTO_DRAIN_ENABLED: "true",
    BOB_AUTO_MERGE_ENABLED: "true",
    BOB_AUTO_REPAIR_ENABLED: "true",
    BOB_ADVANCE_CHECKLIST_ENABLED: "true",
    BOB_DEPLOY_TRACKING_ENABLED: "true",
    BOB_SESSION_REAP_ENABLED: "false",
    BOB_STARVATION_ALERT_ENABLED: "false",
    BOB_DAILY_PLAN_ENABLED: "false",
    BOB_DAILY_DIGEST_ENABLED: "false",
    ...flags,
  }, { waitUntil: vi.fn(), passThroughOnException: vi.fn() });
}

beforeEach(() => vi.clearAllMocks());

it.each(["paused", "coordinator", "", " LEGACY", undefined])(
  "blocks every automatic writer but preserves tracker freshness checks for %s",
  async (owner) => {
    await tick(owner);
    await tick(owner, { BOB_TRACKER_PR_RECONCILE_ENABLED: "true" });
    for (const [name, call] of Object.entries(calls)) {
      expect(call, name).toHaveBeenCalledTimes(name === "sync" ? 2 : 0);
    }
  },
);

it("keeps individual switches and default-on PR reconciliation under legacy ownership", async () => {
  await tick("legacy");
  for (const [name, call] of Object.entries(calls)) expect(call, name).toHaveBeenCalledTimes(1);
  await tick("legacy", { BOB_TRACKER_PR_RECONCILE_ENABLED: "false", BOB_AUTO_MERGE_ENABLED: "false" });
  expect(calls.reconcile).toHaveBeenCalledTimes(1);
  expect(calls.review).toHaveBeenCalledTimes(1);
  expect(calls.drain).toHaveBeenCalledTimes(2);
});

it.each(["paused", "coordinator", undefined, "legacy"])(
  "reaper checks %s before credentials, review and merge",
  (owner) => {
    const file = fileURLToPath(new URL("../../bob-execution/ops/pr-review-reaper.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [file], {
      env: { NODE_ENV: "test", BOB_AUTOMATION_OWNER: owner, REAPER_DRY_RUN: "false" },
      encoding: "utf8",
    });
    if (owner === "legacy") {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("FORGEJO_TOKEN required");
    } else {
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("legacy automation paused");
    }
  },
);

it("runs budget retention once an hour whatever the automation owner, unless switched off", async () => {
  const at = (minute: number, flags: Record<string, string> = {}) =>
    worker.scheduled(
      { scheduledTime: minute * 60_000 },
      { BOB_AUTOMATION_OWNER: "paused", BOB_SESSION_REAP_ENABLED: "false", BOB_AUTO_SYNC_LINEAR_ENABLED: "false", ...flags },
      { waitUntil: vi.fn(), passThroughOnException: vi.fn() },
    );
  await at(1);
  expect(retention).not.toHaveBeenCalled();
  await at(10);
  expect(retention).toHaveBeenCalledTimes(1);
  expect(retention).toHaveBeenCalledWith(expect.anything(), { now: new Date(10 * 60_000) });
  await at(70, { BOB_BUDGET_RETENTION_ENABLED: "false" });
  expect(retention).toHaveBeenCalledTimes(1);
});
