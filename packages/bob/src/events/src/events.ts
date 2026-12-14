import { z } from "zod";
import { bobDetail, stableCorrelation, stableDetail } from "./coordination.js";
import { runwayDetail, verifyDetail } from "./delivery.js";
import { pipelineDetail } from "./pipeline.js";
import { dataflareDetail, kvwnDetail } from "./production.js";
import { bindingSchema, isoTime, nativeEventId, opaque as ref, sourceSchema, type Source } from "./source.js";

export { bindingSchema, sourceSchema, type Binding, type Source } from "./source.js";

export { publicPipeline, watchPipeline, type PipelineDetail } from "./pipeline.js";

// gmackie/mono platform/sdk/runtime/src/services/events.ts. Preserve its strict
// wire boundary so consumers may forward just this portion to the SDK.
export const eventEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal("gmacko.event.v1"),
  eventId: ref,
  type: ref.regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9.-]*$/),
  occurredAt: isoTime,
  producer: ref,
  tenantId: ref,
  subject: z.strictObject({ productId: ref, resourceId: ref, revision: z.int().nonnegative() }),
  actorRef: ref,
  correlationId: ref,
  visibility: z.enum(["private", "tenant", "org", "public"]),
  idempotencyKey: ref,
  payloadRef: ref.optional(),
  payloadDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
});

export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

export const detailSchema = z.discriminatedUnion("kind", [
  dataflareDetail, kvwnDetail, bobDetail, pipelineDetail, runwayDetail, verifyDetail, stableDetail,
]);

export type EventDetail = z.infer<typeof detailSchema>;

export const familyFor = (source: Source) =>
  source === "dataflare" || source === "kvwn" ? "production" : "build";

export const workspaceEventSchema = z.strictObject({
  schemaVersion: z.literal("bob.event.v1"),
  family: z.enum(["production", "build"]),
  envelope: eventEnvelopeSchema,
  binding: bindingSchema,
  sourceEventId: nativeEventId,
  observedAt: isoTime,
  timeBasis: z.enum(["source", "observed"]),
  detail: detailSchema,
}).refine(({ envelope: e, binding: b, detail: d, family, timeBasis, observedAt }) => {
  if (e.producer !== b.source || e.tenantId !== b.tenantId || e.subject.productId !== b.productId ||
      family !== familyFor(b.source) || e.type !== d.kind || !d.kind.startsWith(b.source + ".") ||
      e.actorRef !== "collector/" + b.source || !/^evt:[a-f0-9]{64}$/.test(e.eventId) ||
      e.visibility !== "private" || e.idempotencyKey !== e.eventId || e.payloadRef || e.payloadDigest ||
      (timeBasis === "observed" && e.occurredAt !== observedAt)) return false;

  if (d.kind === "runway.build" || d.kind === "runway.flight")
    return d.workspaceId === b.workspaceId && d.sequence === e.subject.revision &&
      /^res:[a-f0-9]{64}$/.test(e.subject.resourceId) &&
      e.correlationId === (d.kind === "runway.build" ? d.buildId : d.runId);

  if (d.kind === "verify.report" && (d.repositoryId !== b.repositoryId || d.scopeId !== b.scopeId))
    return false;

  if (e.subject.revision !== 1 || e.subject.resourceId !== e.eventId) return false;

  switch (d.kind) {
    case "verify.report": return e.correlationId === d.runId;
    case "bob.resource": return e.correlationId === d.resourceId;
    case "bob.pipeline": return e.correlationId === d.attemptId;
    case "dataflare.activity":
    case "kvwn.issue": return e.correlationId === e.eventId;
    default: return e.correlationId === stableCorrelation(d);
  }
}, "Inconsistent event identity, scope or revision");

export type WorkspaceEvent = z.infer<typeof workspaceEventSchema>;

export const eventPageSchema = z.strictObject({
  events: z.array(workspaceEventSchema).max(200),
  cursor: ref,
  hasMore: z.boolean(),
  truncated: z.boolean(),
}).refine(({ events, hasMore }) =>
  (!hasMore || events.length > 0) &&
  events.every(event => event.binding.tenantId === events[0]?.binding.tenantId),
  "Invalid page boundary or mixed tenants",
);

export type EventPage = z.infer<typeof eventPageSchema>;

// Describe only the public binding and collection state. Configuration, secret
// names, upstream origins and provider cursors stay on the publisher.
export const eventSourcesSchema = z.array(z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  source: sourceSchema,
  binding: bindingSchema,
  acceptsPush: z.boolean(),
  state: z.enum(["pending", "ok", "unavailable", "resync_required"]).optional(),
  lastSuccess: isoTime.optional(),
})).max(512).refine(sources =>
  new Set(sources.map(s => s.id)).size === sources.length &&
  sources.every(s => s.source === s.binding.source && s.binding.tenantId === sources[0]?.binding.tenantId),
  "Inconsistent event source scope",
);

export type EventSources = z.infer<typeof eventSourcesSchema>;
