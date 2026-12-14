// Node-only entry point. Consumers of ./events never need node:crypto or a database.
import { createHash } from "node:crypto";
import { z } from "zod";
import { bob, stable } from "./coordination.js";
import { runway, verify } from "./delivery.js";
import { familyFor, workspaceEventSchema, type WorkspaceEvent } from "./events.js";
import { pipeline } from "./pipeline.js";
import { dataflare, kvwn } from "./production.js";
import { bindingSchema, ms, ref, type Binding } from "./source.js";

export { SourceResyncError } from "./source.js";

const envKey = ref.regex(/^[A-Z][A-Z0-9_]*$/);
const segment = ref.refine(value => value !== "." && value !== "..");

const pullSchema = z.strictObject({
  origin: z.string().refine(raw => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);

    return url.origin === raw && (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
  }),
  credentialEnv: envKey,
  gatekeeperEnv: envKey.optional(),
  buildId: segment.optional(),
  flightId: segment.optional(),
  sinceMs: ms.optional(),
  intervalSeconds: z.int().min(5).max(3600).default(30),
});

export type PullConfig = z.infer<typeof pullSchema>;

const destination = z.strictObject({
  id: ref.regex(/^[a-zA-Z0-9_-]{1,64}$/),
  tokenEnv: envKey.optional(),
  pull: z.unknown().optional(),
  binding: z.record(z.string(), z.unknown()).refine(v => !("tenantId" in v)),
});

function nativeScope(b: Binding) {
  return [b.tenantId, b.productId, b.source, b.project, b.environment,
    b.workspaceId, b.repositoryId, b.scopeId];
}

export const eventConfigSchema = z.strictObject({
  tenantId: ref,
  sources: z.array(destination).min(1).max(512),
}).transform(({ tenantId, sources }) => sources.map(({ binding, ...source }) => ({
  ...source, binding: { ...binding, tenantId },
}))).pipe(z.array(destination.extend({ binding: bindingSchema, pull: pullSchema.optional() }).refine(({ tokenEnv, binding, pull }) => {
  if (!pull) return !!tokenEnv;

  if (binding.source === "runway") {
    return !!pull.buildId !== !!pull.flightId && !!pull.flightId === !!pull.gatekeeperEnv &&
      pull.sinceMs === undefined && segment.safeParse(binding.workspaceId).success;
  }

  if (pull.buildId || pull.flightId || pull.gatekeeperEnv) return false;

  if (binding.source === "kvwn") return pull.sinceMs !== undefined;

  // The Verify journal expires a cursor after 15 minutes. Reserve a minute
  // for scheduling and network delays.
  if (binding.source === "verify") return pull.intervalSeconds <= 840 && pull.sinceMs === undefined;

  return binding.source === "bob" && pull.sinceMs === undefined;
}, "Invalid source transport or resource"))).refine(sources => {
  // Multiple resources may share a producer, but retries must agree on the
  // projection. Aliases are routing metadata, not part of native event IDs.
  const aliases = new Map<string, string>();
  const ids = new Set<string>();

  for (const { id, binding } of sources) {
    const key = JSON.stringify(nativeScope(binding));
    const apps = JSON.stringify([...binding.appIds].sort());

    if (ids.has(id) || (aliases.has(key) && aliases.get(key) !== apps)) return false;
    ids.add(id);
    aliases.set(key, apps);
  }

  return true;
}, "Duplicate source ID or conflicting app bindings");

export type EventSourceConfig = z.infer<typeof eventConfigSchema>[number];

const digest = (fields: (string | undefined)[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

const bobFrame = z.object({ record: z.object({ type: z.literal("pipeline") }) });

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- raw input is dispatched to its native parser.
function decode(b: Binding, input: unknown) {
  switch (b.source) {
    case "dataflare": return dataflare(b, input);
    case "kvwn": return kvwn(b, input);
    case "bob": return bobFrame.safeParse(input).success ? pipeline(input, b) : bob(b, input);
    case "runway": return runway(b, input);
    case "verify": return verify(b, input);
    case "stable": return stable(b, input);
  }
}

export function normalizeEvents(
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- this is the public JSON decoding boundary.
  binding: Binding, input: unknown, receivedAt = Date.now(),
): WorkspaceEvent[] {
  const b = bindingSchema.parse(binding);
  const observedAt = new Date(ms.parse(receivedAt)).toISOString();

  const scope = nativeScope(b);

  return decode(b, input).map(({ id, detail, resource, occurredAt, correlationId }) => {
    const eventId = "evt:" + digest([...scope, detail.kind, id]);

    const subject = resource
      ? { resourceId: "res:" + digest([...scope, resource.id]), revision: resource.revision }
      : { resourceId: eventId, revision: 1 };

    return workspaceEventSchema.parse({
      schemaVersion: "bob.event.v1",
      family: familyFor(b.source),
      envelope: {
        schemaVersion: "gmacko.event.v1", eventId, type: detail.kind,
        occurredAt: occurredAt === undefined ? observedAt : new Date(occurredAt).toISOString(),
        producer: b.source, tenantId: b.tenantId, subject: { productId: b.productId, ...subject },
        actorRef: "collector/" + b.source, correlationId: correlationId ?? eventId,
        visibility: "private", idempotencyKey: eventId,
      },
      sourceEventId: id, binding: b, observedAt,
      timeBasis: occurredAt === undefined ? "observed" : "source", detail,
    });
  });
}
