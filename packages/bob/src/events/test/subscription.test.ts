import { expect, it } from "vitest";
import { eventSourcesSchema, eventPageSchema, publicPipeline, watchPipeline } from "@bob/events";
import { normalizeEvents } from "@bob/events/ingest";

const candidate = { itemId: "BOB-143", attemptId: "attempt-7", sha: "a".repeat(40) };

const binding = {
  tenantId: "acme", source: "bob", productId: "bob",
  appIds: ["mono:bob", "app:bob-worker"], workspaceId: "team",
} as const;

it("projects one private Bob observation into the same exact-head observer used by Arcade", () => {
  const record = {
    ...candidate, type: "pipeline", flights: null, reports: [],
    output: [{ runId: "run-1", sequence: 3, at: 333, status: "running", lines: ["sensitive"] }],
  } as const;

  const frame = { ...record, output: [{ ...record.output[0], lines: ["sensitive"] }], reports: [] };
  const detail = publicPipeline(frame);

  const events = normalizeEvents({ ...binding, appIds: [...binding.appIds] }, {
    id: "observation-1", record: { ...frame, workspaceId: "team" },
  });

  const page = eventPageSchema.parse({ events, hasMore: false, cursor: "c1", truncated: false });
  expect(JSON.stringify(page)).not.toContain("sensitive");
  expect(page.events[0]).toMatchObject({
    schemaVersion: "bob.event.v1", binding, detail,
    envelope: { schemaVersion: "gmacko.event.v1", visibility: "private" },
  });
  const watch = watchPipeline(candidate);
  expect(watch({ ...detail, sha: "b".repeat(40) })).toBe("unrelated");
  expect(watch(detail)).toBe("baseline");
  expect(watch({ ...detail, output: [{ ...detail.output[0]!, sequence: 4 }] })).toBe("changed");
  expect(watch(detail)).toBe("unchanged");
});

it("binds source discovery to a single tenant and never describes a different producer", () => {
  const source = { id: "pipeline", binding, source: "bob", acceptsPush: true };
  expect(eventSourcesSchema.parse([source])).toEqual([source]);

  for (const bad of [
    { ...source, source: "verify" },
    { ...source, credential: "never exposed" },
    { ...source, id: "other", binding: { ...binding, tenantId: "other" } },
    source,
  ]) expect(eventSourcesSchema.safeParse([source, bad]).success).toBe(false);
});

it("rejects credentials and URLs masquerading as public identifiers", () => {
  const unsafe = "https://example.invalid/results?access_token=secret";

  const pipeline = {
    ...candidate, type: "pipeline", output: [{ runId: unsafe, sequence: 1, at: 10, status: "running", lines: [] }],
  };

  expect(() => normalizeEvents({ ...binding, appIds: ["mono:bob"] }, { id: "frame", record: pipeline })).toThrow();
  const scope = { repositoryId: "gmackie/mono", scopeId: "bob" };
  const provider = { ...binding, appIds: ["mono:bob"], source: "verify" as const, ...scope };
  const payload = { reportId: "r1", runId: unsafe, status: "passed", sourceRevision: candidate.sha, inventoryComplete: true };

  expect(() => normalizeEvents(provider, {
    ...scope, type: "report.accepted", id: "v1", occurredAt: "2026-12-01T01:01:00Z", payload,
  })).toThrow();
});

it("stops replay on a tenant change, mismatched attempt or empty continuation", () => {
  const observe = (tenantId: string) => normalizeEvents({ ...binding, tenantId, appIds: ["mono:bob"] }, {
    id: "request", record: { ...candidate, type: "pipeline", output: [] },
  })[0]!;

  const event = observe("acme");
  const page = { cursor: "next", hasMore: true, truncated: false };

  for (const events of [[], [event, observe("foreign")],
    [{ ...event, envelope: { ...event.envelope, correlationId: "wrong" } }]]) {
    expect(eventPageSchema.safeParse({ ...page, events }).success).toBe(false);
  }
});

it("requires Verify polling within the native 15-minute cursor lifetime", async () => {
  const { eventConfigSchema } = await import("@bob/events/ingest");

  const source = {
    id: "tests", binding: { source: "verify", repositoryId: "gmackie/mono", scopeId: "bob",
      productId: "bob", appIds: ["mono:bob"] },
  };

  const read = (intervalSeconds: number) => eventConfigSchema.safeParse({
    tenantId: "acme", sources: [{ ...source, pull: {
      origin: "https://verify.example", credentialEnv: "VERIFY_READ", intervalSeconds,
    } }],
  }).success;

  expect(read(30)).toBe(true);
  expect(read(900)).toBe(false);
});

it("requires a single set of app aliases for each native source scope", async () => {
  const { eventConfigSchema } = await import("@bob/events/ingest");
  const { tenantId, ...scope } = binding;
  const first = { id: "one", tokenEnv: "ONE", binding: scope };

  const check = (appIds: string[]) => eventConfigSchema.safeParse({ tenantId, sources: [
    first, { id: "two", tokenEnv: "TWO", binding: { ...scope, appIds } },
  ] }).success;

  expect(check([...scope.appIds])).toBe(true);
  expect(check(["app:other"])).toBe(false);
});
