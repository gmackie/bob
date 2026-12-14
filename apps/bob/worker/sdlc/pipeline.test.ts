import { expect, it, vi } from "vitest";
import { PipelineSource } from "./pipeline";
import type { ItemSnapshot } from "@bob/sdlc-view";

const sha = "a".repeat(40);
const item = {
  itemId: "i",
  planId: "p",
  state: "validating",
  resourceVersion: 1,
  currentAttemptId: "a",
  execution: {
    attemptId: "a",
    thread: { threadId: "thread", projectId: "p", environmentId: "e" },
    target: {
      environmentId: "e",
      projectId: "p",
      repository: { integrationId: "forgegraph", repositoryId: "org/bob" },
    },
  },
  release: {
    attemptId: "a",
    headSha: sha,
    stage: "checks-running",
    autoMerge: false,
    updatedAt: "today",
  },
  evidenceRefs: ["commit:" + "b".repeat(40)],
  achievedMilestones: [],
  operationIds: [],
} as ItemSnapshot;
const env = {
  SDLC_PIPELINES: JSON.stringify({
    "org/bob": { runway: "source-bob", verify: "verify-bob", scope: "unit" },
  }),
  SDLC_RUNWAY_ORIGIN: "https://runway.example",
  SDLC_RUNWAY_WORKSPACE: "ws",
  SDLC_RUNWAY_TOKEN: "r",
  SDLC_RUNWAY_GATEKEEPER_TOKEN: "g",
  SDLC_VERIFY_ORIGIN: "https://verify.example",
  SDLC_VERIFY_TOKEN: "v",
};
const flight = {
  workspaceId: "ws",
  id: "flight-1",
  updatedAt: 42,
  status: "running",
  inputs: { candidate: { repositoryId: "source-bob", headRevision: sha } },
  legs: [
    { id: "test", current: { status: "running", attempt: 2, operationId: "op", clearance: "private" } },
  ],
};
const report = {
  repositoryId: "verify-bob",
  scopeId: "unit",
  sourceRevision: sha,
  runId: "ci-1",
  reportId: "receipt-1",
  status: "failed",
  complete: true,
  canonicalCases: 12,
};
it("joins exact repository and revision, scopes reports, coalesces watches and keeps private fields off the wire", async () => {
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url === "https://runway.example/api/v1/workspaces/ws/flights") {
      expect(init.headers).toMatchObject({
        Authorization: "Bearer r",
        "x-gatekeeper-authorization": "Bearer g",
      });
      return Response.json([
        flight,
        { ...flight, workspaceId: "else" },
        { ...flight, inputs: { candidate: { repositoryId: "other", headRevision: sha } } },
      ]);
    }
    expect(init.headers).not.toHaveProperty("x-gatekeeper-authorization");
    expect(url).toBe(
      "https://verify.example/api/v1/reports?repositoryId=verify-bob&scopeId=unit&limit=50",
    );
    expect(init.headers).toMatchObject({ Authorization: "Bearer v" });
    return Response.json({
      reports: [report, { ...report, scopeId: "other" }, { ...report, sourceRevision: "b".repeat(40) }],
    });
  });
  const source = new PipelineSource(env, request);
  const [result] = await Promise.all([source.read(item, []), source.read(item, [])]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    itemId: "i",
    attemptId: "a",
    sha,
    flights: [{ id: "flight-1", legs: [{ id: "test", attempt: 2 }] }],
    reports: [{ runId: "ci-1", status: "failed" }],
  });
  expect(JSON.stringify(result)).not.toContain("private");
  expect(await source.read({ ...item, release: null }, [])).toBeNull();
  expect(await source.read({ ...item, currentAttemptId: "retry" }, [])).toBeNull();
});

it("accepts only scoped monotonic Verify frames and never treats an exit as a receipt", async () => {
  let now = 42;
  const source = new PipelineSource(
    env,
    async () => new Response(null, { status: 503 }),
    () => now,
  );
  const frame = {
    repositoryId: "verify-bob",
    scopeId: "unit",
    sha,
    runId: "ci-1",
    sequence: 3,
    status: "running",
    lines: ["\x1b[32mPASS foo", "token=secret"],
  };
  expect(source.ingest("org/bob", { ...frame, scopeId: "other" })).toBe(false);
  expect(source.ingest("org/bob", frame)).toBe(true);
  expect(source.ingest("org/bob", { ...frame, sequence: 2 })).toBe(false);
  const result = await source.read(item, []);
  expect(result?.output).toMatchObject([{ lines: ["PASS foo", "[redacted]"], sequence: 3 }]);
  expect(result?.reports).toBeNull();
  expect(
    (await source.read({ ...item, release: { ...item.release!, headSha: "b".repeat(40) } }, []))?.output,
  ).toEqual([]);
  now += 65000;
  expect((await source.read(item, []))?.output[0]?.status).toBe("interrupted");
  now += 600000;
  expect((await source.read(item, []))?.output).toEqual([]);
});
it("never follows redirects or forwards tokens to a non-HTTPS endpoint", async () => {
  const send = vi.fn(async () => Response.redirect("https://else.example"));
  const source = new PipelineSource({ ...env, SDLC_RUNWAY_ORIGIN: "http://wrong.example" }, send);
  expect(await source.read(item, [])).toMatchObject({ flights: null, reports: null });
  expect(send).toHaveBeenCalledTimes(1);
});

it("tracks published execution-only receipts without using a checkpoint or a sandbox input as a CI head", async () => {
  const source = new PipelineSource(env);
  const receipt = { ...item, release: null, checkpointSha: "d".repeat(40), publishedSha: sha };
  expect(source.match(receipt, [])?.sha).toBe(sha);
  expect(source.match({ ...receipt, publishedSha: undefined }, [])).toBeNull();
  expect(source.match({ ...receipt, currentAttemptId: "other" }, [])).toBeNull();
  expect(
    source.match({ ...receipt, agentRun: { runtime: "cloudflare" } } as ItemSnapshot, []),
  ).toBeNull();
  expect(
    source.match({ ...receipt, release: { ...item.release!, headSha: "b".repeat(40) } }, [])?.sha,
  ).toBe("b".repeat(40));
});

it("relays progress without waiting for CI or triggering new upstream requests", async () => {
  const request = vi.fn(async () => Response.json({ reports: [report] }));
  const source = new PipelineSource(
    { ...env, SDLC_PIPELINES: JSON.stringify({ "org/bob": { verify: "verify-bob", scope: "unit" } }) },
    request,
  );
  source.ingest("org/bob", {
    repositoryId: "verify-bob",
    scopeId: "unit",
    sha,
    runId: "ci-1",
    sequence: 1,
    status: "running",
    lines: ["ok 1"],
  });
  expect((await source.read(item, [], true))?.output[0]?.lines).toEqual(["ok 1"]);
  expect(request).not.toHaveBeenCalled();
  await source.read(item, []);
  expect((await source.read(item, [], true))?.reports?.[0]?.reportId).toBe(report.reportId);
  expect(request).toHaveBeenCalledTimes(1);
});

it("projects only current build receipts with matching flight, leg, operation and attempt", async () => {
  const digest = "sha256:" + "c".repeat(64);
  const receipt = {
    id: "receipt",
    workspaceId: "ws",
    runId: flight.id,
    legId: "compile",
    attempt: 2,
    operationId: "op",
    adapter: { id: "builder" },
    artifact: { digest },
    status: "succeeded",
    externalReference: "private",
    details: "private",
  };
  const read = async (override: object) => {
    const build = {
      ...flight,
      plan: { revision: digest, legs: [{ id: "compile", kind: "build" }] },
      legs: [
        {
          id: "compile",
          current: {
            attempt: 2,
            operationId: "op",
            status: "succeeded",
            receipt: { ...receipt, ...override },
          },
        },
      ],
    };
    const source = new PipelineSource(env, async (url) =>
      url.includes("runway.example")
        ? Response.json([build])
        : Response.json({ reports: [{ ...report, inventoryComplete: false, temporaryCases: 3 }] }),
    );
    return source.read(item, []);
  };
  const result = await read({});
  expect(result?.flights?.[0]).toMatchObject({
    planRevision: digest,
    legs: [
      {
        kind: "build",
        receipt: { id: "receipt", adapter: "builder", status: "succeeded", artifactDigest: digest },
      },
    ],
  });
  expect(result?.reports?.[0]).toMatchObject({ inventoryComplete: false, temporaryCases: 3 });
  expect(JSON.stringify(result)).not.toContain("private");
  for (const mismatch of [
    { runId: "other" },
    { legId: "lint" },
    { attempt: 1 },
    { operationId: "old" },
    { workspaceId: "other" },
  ]) {
    expect((await read(mismatch))?.flights?.[0]?.legs[0]?.receipt).toBeUndefined();
  }
});

const monoTarget = {
  environmentId: "edge",
  projectId: "project-bob",
  repository: { integrationId: "forgejo", repositoryId: "gmackie/mono" },
};

const monoItem = { ...item, execution: { ...item.execution!, target: monoTarget } };

const monoRoute = {
  workspaceId: "workspace",
  target: monoTarget,
  eventSource: "bob-pipeline",
  runway: "source-bob",
  verify: "verify-bob",
  scope: "unit",
};

it("requires one exact workspace and execution target for a product in a shared repository", () => {
  const scoped = (mappings: string, workspace = "workspace") => new PipelineSource({
    ...env, SDLC_EDGE_WORKSPACE_ID: workspace, SDLC_PIPELINES: mappings,
  });

  const routes = {
    "bob-mono": monoRoute,
    "another-product": { ...monoRoute, eventSource: "another", target: { ...monoTarget, projectId: "another" } },
  };

  const source = scoped(JSON.stringify(routes));
  expect(source.match(monoItem, [])?.slug).toBe("bob-mono");
  const otherProject = { ...monoItem, execution: { ...monoItem.execution, target: routes["another-product"].target } };
  expect(source.match(otherProject, [])?.slug).toBe("another-product");

  for (const target of [
    { ...monoTarget, projectId: "not-bound" },
    { ...monoTarget, environmentId: "other" },
    { ...monoTarget, repository: { ...monoTarget.repository, integrationId: "forgegraph" } },
    { ...monoTarget, repository: { ...monoTarget.repository, repositoryId: "mono" } },
  ]) {
    expect(source.match({ ...monoItem, execution: { ...monoItem.execution, target } }, [])).toBeNull();
  }

  expect(scoped(JSON.stringify(routes), "wrong").match(monoItem, [])).toBeNull();
  expect(scoped(JSON.stringify({ ...routes, duplicate: monoRoute })).match(monoItem, [])).toBeNull();
  expect(scoped(JSON.stringify({ "org/bob": monoRoute })).match(item, [])).toBeNull();
  expect(scoped(JSON.stringify({ "org/bob": { ...monoRoute, target: null } })).match(item, [])).toBeNull();
});
