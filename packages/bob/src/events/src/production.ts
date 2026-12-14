import { z } from "zod";
import { opaque, ref, ms, isoTime, type Binding, type Observation } from "./source.js";

const target = z.object({ project: ref, environment: ref });
const dataflareTarget = target.extend({ source: z.literal("dataflare") });
const stationTarget = target.extend({ source: z.literal("kvwn") });
const scope = target.partial().extend({ tenantId: ref.optional() });

// Dataflare's default destination omits both fields. The trusted binding must
// supply them, and a declaration anywhere on the wire must agree with it.
function checkScope(binding: Binding, input: z.output<typeof scope>) {
  if (input.tenantId !== undefined && input.tenantId !== binding.tenantId) {
    throw new Error("Production event tenant does not match binding");
  }

  if (input.project !== undefined && input.project !== binding.project) {
    throw new Error("Production event project does not match binding");
  }

  if (input.environment !== undefined && input.environment !== binding.environment) {
    throw new Error("Production event environment does not match binding");
  }
}

const activity = z.enum([
  "$pageview", "$pageleave", "$click", "$exception", "$web_vitals", "$identify",
  "$set", "$exposure", "$groupidentify", "$issue_alert", "custom",
]);

const identifier = ref.regex(/^[a-zA-Z0-9._:-]+$/);

// Keep release tags (including Sentry-style app@1.2.3), never arbitrary text.
const release = opaque.regex(/^[a-zA-Z0-9._+-]+(?:@v?\d[a-zA-Z0-9._+-]*)?$/);

// Producer release fields can contain arbitrary text. Omit an unsafe optional
// value without discarding other observations from the same page.
const releaseInput = release.nullish().catch(undefined);
const alertType = z.enum(["new", "regression", "spike"]);

const spike = {
  count: z.int().positive().optional(),
  minutes: z.int().positive().optional(),
};

const alert = z.strictObject({
  type: alertType,
  issueId: identifier,
  release: release.optional(),
  ...spike,
});

export const dataflareDetail = z.strictObject({
  kind: z.literal("dataflare.activity"),
  event: activity,
  alert: alert.optional(),
}).refine((d) => (d.event === "$issue_alert") === (d.alert !== undefined));

const alertProperties = z.object({
  alert: alertType,
  issue_id: identifier,
  release: releaseInput,
  ...spike,
});

const properties = z.record(z.string(), z.unknown()).optional();

function dataflareActivity(
  event: z.output<typeof activity>,
  props: z.output<typeof properties>,
): z.output<typeof dataflareDetail> {
  const kind = "dataflare.activity";

  if (event !== "$issue_alert") return { kind, event };
  const { alert: type, issue_id: issueId, release, ...counts } = alertProperties.parse(props);
  const details: z.output<typeof alert> = { type, issueId, ...counts };

  if (release) details.release = release;

  return { kind, event, alert: details };
}

const dataflareEvent = scope.extend({
  id: identifier.max(64),
  event: z.string().min(1).max(200).regex(/^\P{Cc}+$/u).pipe(activity.catch("custom")),
});

const dataflareInput = z.union([
  scope.extend({
    project: ref,
    sent_at: ms.optional(),
    events: z.array(dataflareEvent.extend({ ts: ms, props: properties })).min(1).max(1000),
  }),
  dataflareEvent.extend({
    events: z.never().optional(),
    timestamp: isoTime,
    properties,
  }),
]);

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- provider JSON is validated here.
export function dataflare(binding: Binding, input: unknown): Observation<typeof dataflareDetail>[] {
  dataflareTarget.parse(binding);
  const payload = dataflareInput.parse(input);
  checkScope(binding, payload);

  if (!payload.events) {
    return [{
      id: payload.id,
      occurredAt: Date.parse(payload.timestamp),
      detail: dataflareActivity(payload.event, payload.properties),
    }];
  }

  // A replay has no original receive clock. Preserve the batch's client times.
  return payload.events.map((event) => {
    checkScope(binding, event);

    return { id: event.id, occurredAt: event.ts, detail: dataflareActivity(event.event, event.props) };
  });
}

const level = z.enum(["fatal", "error", "warning", "info", "debug"]);

export const kvwnDetail = z.strictObject({
  kind: z.literal("kvwn.issue"),
  issueId: identifier,
  level,
  release: release.optional(),
});

const stationEvent = scope.extend({
  projectId: z.int().positive(),
  environment: ref,
  eventId: z.string().regex(/^[0-9a-f]{32}$/),
  timestamp: ms,
  issueId: identifier,
  level,
  release: releaseInput,
});

const stationInput = z.union([
  scope.extend({ events: z.array(stationEvent).max(100) }),
  stationEvent.extend({ events: z.never().optional() }),
]);

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- provider JSON is validated here.
export function kvwn(binding: Binding, input: unknown): Observation<typeof kvwnDetail>[] {
  stationTarget.parse(binding);
  const payload = stationInput.parse(input);
  checkScope(binding, payload);
  const events = payload.events ?? [payload];

  return events.map((event) => {
    // Station event detail has only the numeric project ID. Never infer the
    // associated slug from a title, exception body, or another event.
    checkScope(binding, { ...event, project: event.project ?? String(event.projectId) });

    if (event.projectId !== events[0]!.projectId) throw new Error("Mixed KVWN projects");

    const detail: z.output<typeof kvwnDetail> = {
      kind: "kvwn.issue",
      issueId: event.issueId,
      level: event.level,
    };

    if (event.release) detail.release = event.release;

    return { id: event.eventId, occurredAt: event.timestamp, detail };
  });
}
