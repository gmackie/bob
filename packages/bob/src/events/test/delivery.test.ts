import { describe, expect, it } from "vitest";
import { runway, runwayDetail, verify, verifyDetail } from "../src/delivery.js";
import { normalizeEvents } from "../src/ingest.js";
import { SourceResyncError, type Binding } from "../src/source.js";

const target = { tenantId: "acme", productId: "portal", appIds: ["mono:portal", "app:portal"] };
const workspaceId = "engineering";
const runwayBinding: Binding = { ...target, source: "runway", workspaceId };
const occurredAt = 1730000000000;

const build = {
  id: "b:1", workspaceId, buildId: "b", occurredAt, sequence: 1, revision: 1,
  type: "build.created", data: {},
};

const attempt = {
  ...build, id: "b:2", sequence: 2, revision: 2, type: "attempt.created",
  data: { attemptId: "b:attempt:1", fence: 1, providerReference: "private" },
};

const history = {
  ok: true, events: [build, attempt], earliestSequence: 1, latestSequence: 10,
  nextSequence: 2, cursorExpired: false, resyncRequired: false,
};

const flight = {
  id: "flight:dispatch:1", schemaVersion: 1, workspaceId, runId: "flight", occurredAt,
  sequence: 3, aggregateVersion: 3, type: "clearance.consumed", legId: "test",
  actor: { issuer: "private", subject: "private" }, references: ["private"],
};

const dispatch = { ...flight, id: "flight:dispatch:2", sequence: 4, type: "leg.attempt.started" };

describe("Runway delivery events", () => {
  it("retains full composed flight IDs while keeping SDK references bounded", () => {
    const runId = "r".repeat(256);
    const id = runId + ":" + "c".repeat(256) + ":1";
    const long = { ...flight, runId, id };
    const result = normalizeEvents(runwayBinding, [long])[0]!;
    expect(result.sourceEventId).toBe(id);
    expect(result.envelope.correlationId).toBe(runId);
    expect(result.envelope.eventId).toMatch(/^evt:[a-f0-9]{64}$/);
    expect(normalizeEvents(runwayBinding, { ...long, id: id.slice(0, -1) + "2" })[0]!.envelope.eventId)
      .not.toBe(result.envelope.eventId);
    expect(() => runway(runwayBinding, { ...long, id: "x".repeat(2048) })).toThrow();
    expect(() => runway(runwayBinding, { ...long, runId: runId + "x" })).toThrow();
  });

  it("uses the native sequence for reconstruction, including two events in one command", () => {
    const events = runway(runwayBinding, [flight, dispatch]);
    expect(events.map(e => e.resource)).toEqual([
      { id: "flight/flight", revision: 3 }, { id: "flight/flight", revision: 4 },
    ]);
    expect(events[1]).toEqual({
      id: dispatch.id, occurredAt, correlationId: "flight", resource: { id: "flight/flight", revision: 4 },
      detail: {
        kind: "runway.flight", type: "leg.attempt.started", workspaceId,
        runId: "flight", sequence: 4, aggregateVersion: 3, legId: "test",
      },
    });
    expect(runway(runwayBinding, { producer: "flightdeck", event: dispatch })).toEqual([events[1]]);
    expect(runway(runwayBinding, flight)).toEqual([events[0]]);
    expect(runway(runwayBinding, [])).toEqual([]);
  });

  it("projects only selected build evidence from the runtime journal", () => {
    const events = runway(runwayBinding, history);
    expect(events[1]).toEqual({
      id: "b:2", occurredAt, correlationId: "b", resource: { id: "build/b", revision: 2 },
      detail: {
        kind: "runway.build", type: "attempt.created", sequence: 2, revision: 2,
        workspaceId, buildId: "b", attemptId: "b:attempt:1",
      },
    });
    const artifactDigest = "sha256:" + "a".repeat(64);

    const result = runway(runwayBinding, {
      ...build, type: "build.succeeded", data: { artifactDigest, log: "private" },
    })[0]!;

    expect(result.detail).toMatchObject({ artifactDigest });
    expect(runwayDetail.safeParse({ ...result.detail, log: "private" }).success).toBe(false);
    expect(runway(runwayBinding, { ...history, events: [], nextSequence: 10 })).toEqual([]);
  });

  it("retains matching operation and receipt evidence without exposing other references", () => {
    const operationId = "operation:flight:test:2";
    const digest = "sha256:" + "b".repeat(64);
    const started = { ...dispatch, references: [operationId] };
    const outcome = { ...dispatch, type: "leg.succeeded", references: ["private", digest] };
    const admission = { ...build, type: "operation.admitted", data: { operationId } };
    const receipt = { ...build, type: "operation.receipt_registered", data: { receiptId: "private", digest } };

    for (const row of [started, admission]) {
      expect(runway(runwayBinding, row)[0]!.detail).toMatchObject({ operationId });
    }

    for (const row of [outcome, receipt]) {
      const result = runway(runwayBinding, row);
      expect(result[0]!.detail).toMatchObject({ receiptDigest: digest });
      expect(JSON.stringify(result)).not.toContain("private");
    }
  });

  it("requires resync for expired, partial, or discontinuous pages", () => {
    for (const overrides of [
      { resyncRequired: true }, { cursorExpired: true }, { truncated: true },
      { earliestSequence: 2 }, { nextSequence: 1 }, { latestSequence: 1 },
      { events: [build, { ...attempt, sequence: 3 }], nextSequence: 3 },
    ]) {
      expect(() => runway(runwayBinding, { ...history, ...overrides })).toThrow(SourceResyncError);
    }

    expect(() => runway(runwayBinding, [flight, { ...dispatch, sequence: 5 }])).toThrow(SourceResyncError);
  });

  it("rejects unknown events, invalid legs, and crossed resources or scopes", () => {
    for (const input of [
      { ...build, workspaceId: "other" }, { ...history, tenantId: "other" },
      { ...history, events: [build, { ...attempt, buildId: "other" }] },
      [flight, { ...dispatch, runId: "other" }], { ...flight, schemaVersion: 2 },
      { ...flight, legId: null }, { ...flight, type: "flight.held" },
      { producer: "other", event: flight }, { ...build, type: "unrecognized" },
      { ...attempt, sequence: 0 }, { ...attempt, revision: 0 },
      { ...build, data: { artifactDigest: "invalid" } },
    ]) {
      expect(() => runway(runwayBinding, input)).toThrow();
    }

    expect(() => runway({ ...runwayBinding, workspaceId: undefined }, [])).toThrow();
  });
});

const repositoryId = "gmackie/mono";
const scopeId = "portal";
const verifyBinding: Binding = { ...target, source: "verify", repositoryId, scopeId };

const payload = {
  reportId: "r", runId: "run", sourceRevision: "a".repeat(40), status: "passed", inventoryComplete: false,
};

const accepted = {
  id: "evt-report", type: "report.accepted", repositoryId, scopeId,
  occurredAt: new Date(occurredAt).toISOString(),
  payload: { ...payload, trust: "authenticated-collector-assertion", logs: ["private"] },
};

const page = {
  events: [{ ...accepted, id: "enrolled", type: "repository.enrolled", payload: {} }, accepted],
  hasMore: false, nextCursor: "cursor-opaque",
};

describe("Verify customer events", () => {
  it("keeps report revision and inventory evidence distinct from run completeness or a verdict", () => {
    const result = verify(verifyBinding, page);
    expect(result).toEqual([{
      id: "evt-report", occurredAt, correlationId: "run",
      detail: { kind: "verify.report", type: "report.accepted", repositoryId, scopeId, ...payload },
    }]);
    expect(verify(verifyBinding, accepted)).toEqual(result);
    expect(verify(verifyBinding, { ...page, schemaVersion: 1, mode: "live" })).toEqual(result);
    expect(verify(verifyBinding, { ...page, events: [] })).toEqual([]);
    expect(verifyDetail.safeParse({ ...result[0]!.detail, complete: true }).success).toBe(false);
  });

  it("rejects scope mismatches anywhere on the page, invalid reports, or expired cursors", () => {
    for (const input of [
      { ...accepted, repositoryId: "gmackie/other" }, { ...accepted, workspaceId: "foreign" },
      { ...page, events: [accepted, { ...accepted, scopeId: "foreign" }] },
      { ...page, schemaVersion: 2 }, { ...page, mode: "sample" },
      { ...page, resyncRequired: true }, { ...accepted, occurredAt: "invalid" },
      { ...accepted, payload: { ...payload, status: "success" } },
      { ...accepted, payload: { ...payload, sourceRevision: "refs/heads/main" } },
    ]) {
      expect(() => verify(verifyBinding, input)).toThrow();
    }

    expect(() => verify({ ...verifyBinding, scopeId: undefined }, accepted)).toThrow();
  });
});
