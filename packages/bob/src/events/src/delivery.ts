import { z } from "zod";
import { opaque, ref, ms, isoTime, nativeEventId, SourceResyncError, type Binding, type Observation } from "./source.js";

const position = z.int().positive();
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const build = {
  workspaceId: ref,
  buildId: ref,
  sequence: position,
  revision: position,
  type: z.enum([
    "build.created", "build.queued", "build.succeeded", "build.failed",
    "build.cancelled", "build.timed_out", "build.infra_error", "attempt.created",
    "runner.queued", "runner.preparing", "runner.running", "runner.progress",
    "runner.unknown", "runner.withdrawn", "runner.cleanup_confirmed",
    "operation.admitted", "operation.reconciled", "operation.receipt_registered",
    "source.verified", "artifact.collecting", "adapter.unavailable",
  ]),
};

// Project only identifiers and digests. Native data can also contain runner
// handles, diagnostic text and private provider references.
const evidence = {
  attemptId: ref.optional(),
  operationId: ref.optional(),
  subjectDigest: digest.optional(),
  artifactDigest: digest.optional(),
  manifestDigest: digest.optional(),
};

const flight = {
  workspaceId: ref,
  runId: ref,
  sequence: position,
  aggregateVersion: position,
  legId: ref.nullable(),
  type: z.enum([
    "flight.started", "flight.held", "flight.resumed", "flight.cancelled",
    "flight.cancellation_requested", "leg.attempt.started", "leg.succeeded",
    "leg.failed", "leg.outcome_unknown", "leg.retry_requested",
    "clearance.granted", "clearance.consumed", "clearance.revoked",
  ]),
};

const buildDetail = z.strictObject({
  kind: z.literal("runway.build"), ...build, ...evidence, receiptDigest: digest.optional(),
});

const flightDetail = z.strictObject({
  kind: z.literal("runway.flight"), ...flight,
  operationId: ref.optional(), receiptDigest: digest.optional(),
}).refine(row => row.type.startsWith("flight.") === (row.legId === null));

export const runwayDetail = z.discriminatedUnion("kind", [buildDetail, flightDetail]);

const scope = z.object({ tenantId: ref.optional(), workspaceId: ref.optional() });

function checkScope(binding: Binding, row: z.output<typeof scope>) {
  if ((row.tenantId !== undefined && row.tenantId !== binding.tenantId) ||
      (row.workspaceId !== undefined && row.workspaceId !== binding.workspaceId)) {
    throw new Error("Delivery event does not match the bound tenant or workspace");
  }
}

const event = scope.extend({ id: ref, occurredAt: ms, events: z.never().optional() });

const buildEvent = event.extend({
  ...build, data: z.object({ ...evidence, digest: digest.optional() }),
});

const flightEvent = event.extend({
  // Runway composes the event ID from a run ID, a command ID and an ordinal.
  id: nativeEventId, schemaVersion: z.literal(1), ...flight, references: z.array(z.string()).max(2).optional(),
});

const buildPage = scope.extend({
  ok: z.literal(true).optional(),
  events: z.array(buildEvent).max(100),
  earliestSequence: z.int().nonnegative(),
  latestSequence: z.int().nonnegative(),
  nextSequence: z.int().nonnegative(),
  cursorExpired: z.boolean().optional(),
  resyncRequired: z.boolean().optional(),
  truncated: z.boolean().optional(),
});

const runwayInput = z.union([
  buildPage,
  z.array(flightEvent).max(200),
  scope.extend({ producer: z.literal("flightdeck"), event: flightEvent, events: z.never().optional() }),
  buildEvent,
  flightEvent,
]);

function runwayRows(binding: Binding, parsed: z.output<typeof runwayInput>) {
  if (Array.isArray(parsed)) return parsed;
  checkScope(binding, parsed);

  if ("event" in parsed) return [parsed.event];

  if (!parsed.events) return [parsed];
  const { events, earliestSequence, latestSequence, nextSequence } = parsed;

  if (parsed.cursorExpired || parsed.resyncRequired || parsed.truncated ||
      earliestSequence > latestSequence || nextSequence > latestSequence ||
      (events[0] && events[0].sequence < earliestSequence) ||
      (events.at(-1)?.sequence ?? latestSequence) !== nextSequence) {
    throw new SourceResyncError("Runway build history requires resync");
  }

  return events;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- provider JSON is validated here.
export function runway(binding: Binding, input: unknown): Observation<typeof runwayDetail>[] {
  if (binding.source !== "runway" || !binding.workspaceId) throw new Error("Runway workspace required");
  const rows = runwayRows(binding, runwayInput.parse(input));

  return rows.map((row, index) => {
    checkScope(binding, row);
    const previous = rows[index - 1];
    const { id, occurredAt, tenantId: _tenant, events: _events, ...fields } = row;
    const buildRow = "buildId" in fields;
    const correlationId = buildRow ? fields.buildId : fields.runId;

    if (previous && ("buildId" in previous ? previous.buildId : previous.runId) !== correlationId) {
      throw new Error("Runway history spans multiple resources");
    }

    if (previous && previous.sequence + 1 !== fields.sequence) {
      throw new SourceResyncError("Runway history is not contiguous");
    }

    // A dispatch produces two events at one aggregateVersion. The event
    // sequence provides a unique replay position within this flight or build.
    const resource = { id: (buildRow ? "build/" : "flight/") + correlationId, revision: fields.sequence };

    if (buildRow) {
      const { data: { digest, ...evidence }, ...build } = fields;
      const detail: z.output<typeof buildDetail> = { kind: "runway.build", ...build, ...evidence };

      if (build.type === "operation.receipt_registered" && digest) detail.receiptDigest = digest;

      return { id, occurredAt, resource, correlationId, detail };
    }

    const { schemaVersion: _version, references, ...flight } = fields;
    const detail = flightDetail.parse({ kind: "runway.flight", ...flight });

    // Only the operation and receipt join keys may cross this boundary.
    // Other references include clearance IDs and authorization records.
    if (references && flight.type === "leg.attempt.started") {
      const prefix = `operation:${flight.runId}:${flight.legId}:`;
      const op = references[0];

      if (op?.startsWith(prefix) && /^[1-9]\d*$/.test(op.slice(prefix.length)) && ref.safeParse(op).success) {
        detail.operationId = op;
      }
    } else if (references && ["leg.succeeded", "leg.failed", "leg.outcome_unknown"].includes(flight.type)) {
      detail.receiptDigest = digest.parse(references[1]);
    }

    return { id, occurredAt, resource, correlationId, detail };
  });
}

const report = {
  reportId: ref,
  runId: ref,
  sourceRevision: ref.min(7).regex(/^(?!develop$|refs\/heads\/)[a-z0-9._:/@-]+$/i),
  status: z.enum(["passed", "failed", "timed_out", "cancelled"]),
  inventoryComplete: z.boolean(),
};

const reportPayload = z.object(report);

export const verifyDetail = z.strictObject({
  kind: z.literal("verify.report"),
  type: z.literal("report.accepted"),
  repositoryId: ref,
  scopeId: ref,
  ...report,
});

const customerEvent = scope.extend({
  id: ref,
  type: ref,
  repositoryId: ref,
  scopeId: ref,
  occurredAt: isoTime,
  payload: z.unknown(),
});

const verifyInput = z.union([
  customerEvent.extend({ type: z.literal("report.accepted"), events: z.never().optional() }),
  scope.extend({
    schemaVersion: z.literal(1).optional(),
    mode: z.literal("live").optional(),
    events: z.array(customerEvent).max(50),
    nextCursor: opaque,
    hasMore: z.boolean(),
    resyncRequired: z.literal(false).optional(),
  }),
]);

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- provider JSON is validated here.
export function verify(binding: Binding, input: unknown): Observation<typeof verifyDetail>[] {
  if (binding.source !== "verify" || !binding.repositoryId || !binding.scopeId) {
    throw new Error("Verify repository and scope required");
  }

  const parsed = verifyInput.parse(input);
  checkScope(binding, parsed);
  const rows = parsed.events ?? [parsed];
  const observations: Observation<typeof verifyDetail>[] = [];

  for (const row of rows) {
    checkScope(binding, row);
    const { id, type, repositoryId, scopeId, occurredAt, payload } = row;

    if (repositoryId !== binding.repositoryId || scopeId !== binding.scopeId) {
      throw new Error("Verify scope mismatch");
    }

    // The scoped customer journal also carries enrollment and policy events.
    // A report is immutable. The opaque page cursor is not a report revision.
    if (type !== "report.accepted") continue;
    const fields = reportPayload.parse(payload);
    observations.push({
      id, occurredAt: Date.parse(occurredAt), correlationId: fields.runId,
      detail: { kind: "verify.report", type, repositoryId, scopeId, ...fields },
    });
  }

  return observations;
}
