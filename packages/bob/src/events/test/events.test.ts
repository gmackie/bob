import { describe, expect, it } from "vitest";
import {
  bindingSchema, eventEnvelopeSchema, eventPageSchema, watchPipeline, workspaceEventSchema,
  type Binding,
} from "../src/events.js";
import { eventConfigSchema, normalizeEvents } from "../src/ingest.js";
import { pipeline } from "../src/pipeline.js";

const digest = "sha256:" + "a".repeat(64);
const now = Date.parse("2026-12-13T16:00:00.000Z");
const tenantId = "alpha";
const product = { productId: "reports", appIds: ["mono:reports", "app:reports-worker"] };

const analytics: Binding = {
  tenantId, ...product, source: "dataflare", project: "reports-web", environment: "production",
};

const activity = {
  id: "event-7", event: "$pageview", timestamp: "2026-12-13T10:45:00-05:00",
  url: "https://example.test/sensitive", person: { name: "sensitive" },
};

describe("SDK event envelope", () => {
  // The projection fixture from mono/platform/sdk/runtime/test/services.test.mjs.
  const sdk = {
    schemaVersion: "gmacko.event.v1", type: "report.updated", occurredAt: "2026-12-13T15:45:00Z",
    eventId: "event-7", producer: "reports", tenantId: "alpha", actorRef: "u1",
    correlationId: "operation1", visibility: "private", idempotencyKey: "v7",
    subject: { productId: "reports", resourceId: "doc-1", revision: 7 },
  };

  it("accepts SDK frames independently of Bob metadata", () => {
    expect(eventEnvelopeSchema.parse(sdk)).toStrictEqual(sdk);
    const extended = { ...sdk, visibility: "org", payloadRef: "doc-1/v7", payloadDigest: digest };
    expect(eventEnvelopeSchema.parse(extended)).toStrictEqual(extended);
    expect(workspaceEventSchema.safeParse(sdk).success).toBe(false);
  });

  it("rejects unknown versions, invalid references, malformed subjects and extra fields", () => {
    expect(eventEnvelopeSchema.safeParse("ping").success).toBe(false);

    for (const change of [
      { schemaVersion: "v2" }, { privateBody: "sensitive" }, { type: "report" },
      { occurredAt: "2026-12-13T15:45:00" }, { eventId: "x".repeat(257) },
      { actorRef: "two words" }, { payloadDigest: "sha256:short" },
      { subject: { ...sdk.subject, revision: -1 } }, { subject: { ...sdk.subject, raw: "sensitive" } },
    ]) expect(eventEnvelopeSchema.safeParse({ ...sdk, ...change }).success).toBe(false);
  });
});

describe("source configuration and normalized identity", () => {
  it("binds both app namespaces to a single product under the configured tenant", () => {
    const binding = { ...product, source: "dataflare", project: "reports-web", environment: "production" };
    const source = { id: "reports-web", tokenEnv: "REPORTS_EVENTS", binding };
    expect(eventConfigSchema.parse({ tenantId, sources: [source] })).toStrictEqual([
      { ...source, binding: analytics },
    ]);

    for (const change of [
      { tenantId: "other" }, { project: undefined }, { raw: "sensitive" },
      { appIds: ["mono:other"] }, { appIds: ["app:reports", "app:reports"] },
    ]) {
      const sources = [{ ...source, binding: { ...binding, ...change } }];
      expect(eventConfigSchema.safeParse({ tenantId, sources }).success).toBe(false);
    }

    expect(bindingSchema.safeParse({ ...analytics, source: "unknown" }).success).toBe(false);
  });

  it("keeps source and receipt clocks separate and makes replay independent of app aliases", () => {
    const event = normalizeEvents(analytics, activity, now)[0]!;
    const { eventId } = event.envelope;
    expect(eventId).toMatch(/^evt:[a-f0-9]{64}$/);
    expect(event).toStrictEqual({
      schemaVersion: "bob.event.v1", family: "production", sourceEventId: "event-7",
      binding: analytics, observedAt: "2026-12-13T16:00:00.000Z", timeBasis: "source",
      detail: { kind: "dataflare.activity", event: "$pageview" },
      envelope: {
        schemaVersion: "gmacko.event.v1", eventId, producer: "dataflare", type: "dataflare.activity",
        tenantId, actorRef: "collector/dataflare", visibility: "private",
        occurredAt: "2026-12-13T15:45:00.000Z", idempotencyKey: eventId, correlationId: eventId,
        subject: { productId: "reports", resourceId: eventId, revision: 1 },
      },
    });
    const retry = normalizeEvents({ ...analytics, appIds: ["mono:reports"] }, activity, now + 1)[0]!;
    expect(retry.envelope).toStrictEqual(event.envelope);
    expect(retry.observedAt).not.toBe(event.observedAt);

    for (const scope of [
      { tenantId: "beta" }, { project: "mobile" }, { environment: "staging" },
      { productId: "other", appIds: ["mono:other"] },
    ]) {
      const other = normalizeEvents({ ...analytics, ...scope }, activity, now)[0]!;
      expect(other.envelope.eventId).not.toBe(eventId);
    }

    expect(() => normalizeEvents(analytics, activity, -1)).toThrow();
  });

  it("validates event metadata and private projection at the page boundary", () => {
    const event = normalizeEvents(analytics, activity, now)[0]!;
    const page = { events: [event], cursor: "after-1", hasMore: false, truncated: false };
    expect(eventPageSchema.parse(page)).toStrictEqual(page);
    expect(eventPageSchema.safeParse({ ...page, events: Array(201).fill(event) }).success).toBe(false);
    const { envelope, detail } = event;

    for (const change of [
      { family: "build" }, { timeBasis: "observed" }, { extra: "sensitive" },
      { binding: { ...analytics, tenantId: "other" } }, { detail: { ...detail, person: "sensitive" } },
      { envelope: { ...envelope, type: "kvwn.issue" } }, { envelope: { ...envelope, producer: "bob" } },
      { envelope: { ...envelope, payloadRef: "sensitive" } }, { envelope: { ...envelope, visibility: "public" } },
      { envelope: { ...envelope, actorRef: "u1" } },
      { envelope: {
        ...envelope, eventId: "foreign", idempotencyKey: "foreign", correlationId: "foreign",
        subject: { ...envelope.subject, resourceId: "foreign" },
      } },
      { envelope: { ...envelope, idempotencyKey: "other" } },
      { envelope: { ...envelope, subject: { ...envelope.subject, revision: 2 } } },
      { envelope: { ...envelope, subject: { ...envelope.subject, productId: "other" } } },
    ]) {
      expect(eventPageSchema.safeParse({ ...page, events: [{ ...event, ...change }] }).success).toBe(false);
    }
  });

  it("projects Runway events onto one scoped resource using its contiguous sequence", () => {
    const binding: Binding = { ...product, tenantId, source: "runway", workspaceId: "w1" };

    const build = {
      id: "a", workspaceId: "w1", buildId: "b1", sequence: 5, revision: 3, occurredAt: now,
      type: "build.queued", data: { diagnostic: "sensitive" },
    };

    const queued = normalizeEvents(binding, build, now)[0]!;
    const next = normalizeEvents(binding, { ...build, id: "b", sequence: 6, type: "build.succeeded" }, now)[0]!;
    expect(queued.envelope.subject.revision).toBe(5);
    expect(next.envelope.subject).toEqual({ ...queued.envelope.subject, revision: 6 });
    expect(next.envelope.eventId).not.toBe(queued.envelope.eventId);
    expect(next.envelope.correlationId).toBe("b1");
    expect(JSON.stringify(next)).not.toContain("sensitive");
    expect(workspaceEventSchema.safeParse({ ...next, binding: { ...binding, workspaceId: "w2" } }).success).toBe(false);
    const envelope = { ...next.envelope, correlationId: "other-build" };
    expect(workspaceEventSchema.safeParse({ ...next, envelope }).success).toBe(false);
  });

  it("rejects a Verify report moved to another repository or scope", () => {
    const binding: Binding = { ...product, tenantId, source: "verify", repositoryId: "mono", scopeId: "reports" };

    const event = normalizeEvents(binding, {
      type: "report.accepted", id: "message-1", repositoryId: "mono", scopeId: "reports",
      occurredAt: activity.timestamp,
      payload: {
        reportId: "report-1", runId: "tests-1", sourceRevision: "a".repeat(40), status: "passed",
        inventoryComplete: true, results: ["sensitive"],
      },
    }, now)[0]!;

    expect(event.envelope.correlationId).toBe("tests-1");
    expect(JSON.stringify(event)).not.toContain("sensitive");

    for (const change of [{ repositoryId: "other" }, { scopeId: "other" }]) {
      expect(workspaceEventSchema.safeParse({ ...event, binding: { ...binding, ...change } }).success).toBe(false);
    }
  });

  it("separates production issues from agent state even for matching native IDs", () => {
    const id = "a".repeat(32);

    const error = normalizeEvents({ ...analytics, source: "kvwn" }, {
      eventId: id, projectId: 7, project: analytics.project, environment: "production",
      timestamp: now, issueId: "i-1", level: "fatal", title: "sensitive",
    }, now)[0]!;

    const agent = normalizeEvents({ ...product, tenantId, source: "stable" }, {
      id, record: {
        tenantId, kind: "stable.agent/v1", agentId: "agent-1", profileRevision: "v1",
        lifecycle: "active", purpose: "sensitive",
      },
    }, now)[0]!;

    expect(error).toMatchObject({ family: "production", timeBasis: "source", detail: { kind: "kvwn.issue" } });
    expect(agent).toMatchObject({ family: "build", timeBasis: "observed", detail: { kind: "stable.agent" } });
    expect(agent.envelope.eventId).not.toBe(error.envelope.eventId);
    expect(JSON.stringify([error, agent])).not.toContain("sensitive");
  });
});

describe("Bob pipeline frames", () => {
  const binding: Binding = { ...product, tenantId, source: "bob" };
  const head = { itemId: "item-1", attemptId: "attempt-2", sha: "a".repeat(40) };
  const output = { runId: "run-1", sequence: 4, status: "running", at: now, lines: ["sensitive"] };
  const record = { ...head, type: "pipeline", output: [output] };
  const observation = { id: "frame-1", record };

  it("keeps only public pipeline fields and labels the receipt clock when no source clock exists", () => {
    const receipt = { id: "r1", status: "succeeded", adapter: "ci", artifactDigest: digest, notes: "sensitive" };
    const leg = { id: "leg-1", kind: "build", status: "succeeded", attempt: 1, receipt, trace: "sensitive" };
    const flights = [{ id: "f1", status: "running", updatedAt: now, legs: [leg], message: "sensitive" }];

    const reports = [{
      runId: "run-1", reportId: "report-1", status: "passed", complete: true,
      canonicalCases: 1, results: ["sensitive"],
    }];

    const input = { ...observation, record: { ...record, flights, reports, privateNotes: "sensitive" } };
    const event = normalizeEvents(binding, input, now)[0]!;
    expect(event).toMatchObject({
      family: "build", timeBasis: "observed",
      envelope: { correlationId: head.attemptId, occurredAt: event.observedAt },
      detail: {
        kind: "bob.pipeline", ...head,
        flights: [{ legs: [{ receipt: { artifactDigest: digest } }] }],
        reports: [{ reportId: "report-1" }], output: [{ runId: output.runId, sequence: output.sequence }],
      },
    });
    expect(JSON.stringify(event)).not.toContain("sensitive");
    const timed = normalizeEvents(binding, { ...input, occurredAt: 0 }, now)[0]!;
    expect(timed.envelope.eventId).toBe(event.envelope.eventId);
    expect(timed.timeBasis).toBe("source");
    expect(timed.envelope.occurredAt).toBe("1970-01-01T00:00:00.000Z");
  });

  it("distinguishes unavailable providers, no matches and unconfigured providers", () => {
    const absent = pipeline(observation)[0]!;
    expect(absent.detail.flights).toBeUndefined();
    const partial = pipeline({ ...observation, record: { ...record, flights: null, reports: [] } })[0]!;
    expect(partial.detail.flights).toBeNull();
    expect(partial.detail.reports).toEqual([]);

    for (const invalid of [{ sha: "short" }, { output: [{ ...output, lines: "private" }] }, { type: "board" }]) {
      expect(() => normalizeEvents(binding, { ...observation, record: { ...record, ...invalid } }, now)).toThrow();
    }
  });

  it("uses the Arcade observer's high-water mark for the exact published head and attempt", () => {
    const watch = watchPipeline(head);
    const { detail } = pipeline(observation)[0]!;

    for (const unrelated of [{ itemId: "other" }, { attemptId: "prior" }, { sha: "b".repeat(40) }]) {
      expect(watch({ ...detail, ...unrelated })).toBe("unrelated");
    }

    expect(watch(detail)).toBe("baseline");
    expect(watch(detail)).toBe("unchanged");
    expect(watch({ ...detail, output: [] })).toBe("unchanged");
    expect(watch({ ...detail, output: [{ ...detail.output[0]!, sequence: 3 }] })).toBe("unchanged");
    expect(watch({ ...detail, output: [{ ...detail.output[0]!, status: "finished" }] })).toBe("changed");
    expect(watch(detail)).toBe("unchanged");
    expect(watch({ ...detail, output: [{ ...detail.output[0]!, sequence: 5 }] })).toBe("changed");
  });
});
