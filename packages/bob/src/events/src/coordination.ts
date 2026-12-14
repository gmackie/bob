import { z } from "zod";
import { opaque, ref, ms, isoTime, type Binding, type Observation } from "./source.js";

const opaqueId = ref.max(128);

const change = {
  resourceId: opaqueId,
  resourceVersion: z.int().positive(),
  sequence: z.int().positive(),
};

export const bobDetail = z.strictObject({ kind: z.literal("bob.resource"), ...change });

// ReadEvents is scoped by the coordinator's credentials. It returns invalidations
// only. A later GetItem/GetPlan response may already describe a newer revision.
const bobScope = { tenantId: ref.optional(), workspaceId: ref.optional() };

const bobPage = z.object({
  contractVersion: z.literal("1"),
  ...bobScope,
  nextCursor: opaque.max(128),
  events: z.array(z.object({
    ...bobScope,
    eventId: opaqueId,
    recordedAt: isoTime,
    ...change,
  })).max(100),
});

function checkScope(binding: Binding, tenantId?: string, workspaceId?: string) {
  if (tenantId !== undefined && tenantId !== binding.tenantId) {
    throw new Error("Event tenant does not match binding");
  }

  if (workspaceId !== undefined && workspaceId !== binding.workspaceId) {
    throw new Error("Event workspace does not match binding");
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decode coordinator JSON here.
export function bob(binding: Binding, input: unknown): Observation<typeof bobDetail>[] {
  if (binding.source !== "bob") throw new Error("Expected a Bob binding");
  const page = bobPage.parse(input);
  checkScope(binding, page.tenantId, page.workspaceId);

  return page.events.map(({ tenantId, workspaceId, eventId, recordedAt, ...fields }, i) => {
    checkScope(binding, tenantId, workspaceId);

    // Sequence is tenant-wide, but visibility is per owner. Skips are normal.
    if (i > 0 && page.events[i - 1]!.sequence >= fields.sequence) {
      throw new Error("Bob events are out of order");
    }

    return {
      id: eventId,
      occurredAt: Date.parse(recordedAt),
      correlationId: fields.resourceId,
      detail: { kind: "bob.resource", ...fields },
    };
  });
}

const stableRef = ref.regex(/^[a-z][a-z0-9._:/-]{0,127}$/);
const proposed = z.literal("proposed");
const runtime = z.enum(["agents-sdk", "agentos"]);

// Strip private context, owners and grants from producer records. The public
// detail accepts only the fields declared alongside its v1 mapping.
function contract<K extends string, S extends { kind: z.ZodLiteral<string> }>(nativeKind: K, fields: S) {
  return {
    record: z.object({
      ...fields,
      tenantId: stableRef,
      workspaceId: ref.optional(),
      kind: z.literal(nativeKind).transform(() => fields.kind.value),
    }),
    detail: z.strictObject(fields),
  };
}

const agent = contract("stable.agent/v1", {
  kind: z.literal("stable.agent"),
  agentId: stableRef,
  profileRevision: stableRef,
  lifecycle: z.enum(["proposed", "active", "suspended", "retired"]),
});

const proposal = {
  status: proposed,
  agentId: stableRef,
  profileRevision: stableRef,
  missionId: stableRef,
};

const mission = contract("stable.mission-proposal/v1", {
  kind: z.literal("stable.mission"),
  ...proposal,
  expiresAt: isoTime.refine((s) => s.endsWith("Z")),
});

const handoff = contract("stable.bob-handoff-proposal/v1", {
  kind: z.literal("stable.handoff"),
  ...proposal,
  orchestrator: z.literal("bob"),
  assignmentId: stableRef,
});

const execution = {
  requestId: stableRef,
  profileRevision: stableRef,
  agentRef: stableRef,
  missionRef: stableRef.nullable(),
  assignmentRef: stableRef.nullable(),
};

const request = contract("stable.execution-request/v1", {
  kind: z.literal("stable.request"),
  ...execution,
  requester: z.enum(["stable", "bob", "external"]),
  workload: z.enum(["interactive", "durable", "isolated"]),
  preferredRuntime: runtime.or(z.literal("auto")),
  allowedRuntimes: z.array(runtime).min(1).max(2),
});

const placement = contract("stable.runtime-placement-proposal/v1", {
  kind: z.literal("stable.placement"),
  ...execution,
  status: proposed,
  runtime,
  installationId: stableRef,
});

export const stableDetail = z.discriminatedUnion("kind", [
  agent.detail, mission.detail, handoff.detail, placement.detail,
  request.detail.refine((r) =>
    (r.requester !== "bob" || r.assignmentRef !== null)
    && new Set(r.allowedRuntimes).size === r.allowedRuntimes.length
    && (r.preferredRuntime === "auto" || r.allowedRuntimes.includes(r.preferredRuntime)),
  ),
]);

// Stable's v1 records have no event identity or clock. The collector must keep
// the same ID on replay and assign a new one for each independent observation.
const stableInput = z.strictObject({
  id: ref,
  occurredAt: ms.optional(),
  record: z.discriminatedUnion("kind", [
    agent.record, mission.record, handoff.record, request.record, placement.record,
  ]),
});

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- decode collector JSON here.
export function stable(binding: Binding, input: unknown): Observation<typeof stableDetail>[] {
  if (binding.source !== "stable") throw new Error("Expected a Stable binding");
  const { record: { tenantId, workspaceId, ...fields }, ...observation } = stableInput.parse(input);
  checkScope(binding, tenantId, workspaceId);
  const detail = stableDetail.parse(fields);

  return [{ ...observation, correlationId: stableCorrelation(detail), detail }];
}

export function stableCorrelation(detail: z.output<typeof stableDetail>) {
  return detail.kind === "stable.agent" ? detail.agentId :
    "missionId" in detail ? detail.missionId :
    detail.missionRef ?? detail.assignmentRef ?? detail.requestId;
}
