import { describe, expect, it } from "vitest";
import { bob, bobDetail, stable, stableDetail } from "../src/coordination.js";
import type { Binding } from "../src/source.js";

const tenantId = "tenant:acme";
const coordinator: Binding = { source: "bob", productId: "store", appIds: ["mono:store"], tenantId };
const registry: Binding = { ...coordinator, source: "stable" };

describe("Bob ReadEvents", () => {
  const change = {
    eventId: "event:4", resourceId: "item:8", resourceVersion: 2, sequence: 4,
    recordedAt: "2026-12-13T12:00:00Z",
  };

  const page = { contractVersion: "1", nextCursor: "opaque:9", events: [change] };

  it("keeps producer IDs, source time and sparse sequences without inferring a state transition", () => {
    const events = [
      { ...change, pendingInput: { question: "private" } },
      { ...change, eventId: "event:9", resourceVersion: 5, sequence: 9 },
    ];

    const observations = bob(coordinator, { ...page, events });
    expect(observations).toEqual([
      { id: "event:4", occurredAt: 1797163200000, correlationId: "item:8",
        detail: { kind: "bob.resource", resourceId: "item:8", resourceVersion: 2, sequence: 4 } },
      { id: "event:9", occurredAt: 1797163200000, correlationId: "item:8",
        detail: { kind: "bob.resource", resourceId: "item:8", resourceVersion: 5, sequence: 9 } },
    ]);
    expect(bob(coordinator, { ...page, events: [] })).toEqual([]);
    expect(bobDetail.safeParse({ ...observations[0]!.detail, state: "completed" }).success).toBe(false);
  });

  it("rejects the entire page on an invalid change, page or scope", () => {
    for (const update of [
      { tenantId: "other" }, { contractVersion: "2" }, { nextCursor: null },
      { events: [change, { ...change, sequence: 5, tenantId: "other" }] },
      { events: [{ ...change, workspaceId: "foreign" }] },
      { events: [change, { ...change, sequence: 3 }] },
      { events: [{ ...change, recordedAt: "yesterday" }] },
      { events: [{ ...change, resourceVersion: 0 }] },
    ]) expect(() => bob(coordinator, { ...page, ...update })).toThrow();
    expect(() => bob(registry, page)).toThrow();
  });
});

describe("Stable v1 records", () => {
  const profileRevision = "profile:v1";
  const agent = { agentId: "agent:a", profileRevision };
  const mission = { ...agent, missionId: "mission:m", status: "proposed" };

  const execution = {
    requestId: "req:1", agentRef: agent.agentId, profileRevision,
    missionRef: mission.missionId, assignmentRef: "assignment:b",
  };

  const request = {
    ...execution, requester: "bob", workload: "durable",
    preferredRuntime: "agents-sdk", allowedRuntimes: ["agents-sdk", "agentos"],
  };

  const placement = { ...execution, runtime: "agents-sdk", installationId: "inst:1", status: "proposed" };

  const observation = <Fields>(kind: string, fields: Fields) => ({
    id: "collector:1", record: { tenantId, kind, ...fields },
  });

  it("keeps the collector's identity and time and strips owner, instructions and private context", () => {
    const input = observation("stable.agent/v1", {
      ...agent, lifecycle: "active", purpose: "private", owner: { kind: "group", ref: "private" },
    });

    const detail = { kind: "stable.agent", ...agent, lifecycle: "active" };
    expect(stable(registry, input)).toEqual([{ id: input.id, correlationId: agent.agentId, detail }]);
    expect(stable(registry, { ...input, id: "collector:3", occurredAt: 50 }))
      .toEqual([{ id: "collector:3", occurredAt: 50, correlationId: agent.agentId, detail }]);
    expect(stableDetail.safeParse({ ...detail, purpose: "private" }).success).toBe(false);
  });

  it("distinguishes proposals and requests without manufacturing admission or occurrence times", () => {
    const expiresAt = "2027-01-01T00:00:00Z";
    const handoff = { ...mission, orchestrator: "bob", assignmentId: execution.assignmentRef };

    for (const [nativeKind, kind, fields] of [
      ["stable.mission-proposal/v1", "stable.mission", { ...mission, expiresAt }],
      ["stable.bob-handoff-proposal/v1", "stable.handoff", handoff],
      ["stable.execution-request/v1", "stable.request", request],
      ["stable.runtime-placement-proposal/v1", "stable.placement", placement],
    ] as const) {
      const input = observation(nativeKind, { ...fields, objective: "private", contextRefs: ["private"] });
      expect(stable(registry, input)).toEqual([
        { id: input.id, correlationId: mission.missionId, detail: { kind, ...fields } },
      ]);
    }
  });

  it("correlates requests without missions by assignment, then by request", () => {
    for (const assignmentRef of [execution.assignmentRef, null]) {
      const input = observation("stable.execution-request/v1", {
        ...request, missionRef: null, assignmentRef, requester: "stable",
      });

      expect(stable(registry, input)[0]!.correlationId).toBe(assignmentRef ?? request.requestId);
    }
  });

  it("rejects cross-tenant records, unsupported versions, made-up receipts and invalid requests", () => {
    for (const input of [
      observation("stable.agent/v1", { ...agent, lifecycle: "active", tenantId: "other" }),
      observation("stable.agent/v2", { ...agent, lifecycle: "active" }),
      observation("stable.runtime-placement-proposal/v1", { ...placement, status: "running" }),
      observation("stable.execution-request/v1", { ...request, assignmentRef: null }),
      observation("stable.execution-request/v1", { ...request, allowedRuntimes: ["agentos"] }),
      observation("stable.execution-request/v1", { ...request, agentRef: "invalid ref" }),
    ]) expect(() => stable(registry, input)).toThrow();
    expect(() => stable(coordinator, observation("stable.execution-request/v1", request))).toThrow();
  });
});
