import { z } from "zod";
import { observePipeline } from "@bob/arcade";
import { parsePipeline, type PipelineMessage } from "@bob/sdlc-view";
import { ms, ref, type Binding, type Observation } from "./source.js";

const status = ref.regex(/^[a-z][a-z0-9_-]{0,47}$/);
const count = z.int().nonnegative();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const leg = z.strictObject({
  id: ref, kind: status.optional(), status, attempt: count,
  operationId: ref.optional(),
  receipt: z.strictObject({
    id: ref, adapter: ref, status, artifactDigest: digest.optional(),
  }).optional(),
});

const flight = z.strictObject({
  id: ref, status, updatedAt: ms, planRevision: digest.optional(), legs: z.array(leg).max(24),
});

const report = z.strictObject({
  runId: ref, reportId: ref, status, complete: z.boolean(),
  inventoryComplete: z.boolean().optional(), canonicalCases: count.nullable(),
  temporaryCases: count.optional(),
});

const output = z.strictObject({
  runId: ref, sequence: count, status: z.enum(["running", "finished", "interrupted"]), at: ms,
});

export const pipelineDetail = z.strictObject({
  kind: z.literal("bob.pipeline"),
  itemId: ref, attemptId: ref, sha,
  // Absent, unavailable and connected with no matches have distinct meanings.
  flights: z.array(flight).max(8).nullish(),
  reports: z.array(report).max(12).nullish(),
  output: z.array(output).max(3),
});

export type PipelineDetail = z.infer<typeof pipelineDetail>;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Bob's parsePipeline validates provider input.
export function pipeline(input: unknown, binding?: Binding): Observation<typeof pipelineDetail>[] {
  // Like Stable records, a watched-item frame has no delivery ID or source clock.
  const { id, occurredAt, record } = z.strictObject({
    id: ref, occurredAt: ms.optional(), record: z.unknown(),
  }).parse(input);

  const scope = z.object({ tenantId: ref.optional(), workspaceId: ref.optional() }).parse(record);

  if ((scope.tenantId && scope.tenantId !== binding?.tenantId) ||
      (scope.workspaceId && scope.workspaceId !== binding?.workspaceId))
    throw new Error("Pipeline does not match the binding");
  const frame = parsePipeline(record);

  if (!frame) throw new Error("Invalid Bob pipeline frame");
  const detail = publicPipeline(frame);

  return [{ id, occurredAt, detail, correlationId: detail.attemptId }];
}

// Explicit projection at both the edge and the feed. In particular, do not let
// terminal output, signed URLs or arbitrary receipt fields cross the boundary.
export function publicPipeline(frame: PipelineMessage): PipelineDetail {
  return pipelineDetail.parse({
    kind: "bob.pipeline", itemId: frame.itemId, attemptId: frame.attemptId, sha: frame.sha,
    flights: frame.flights?.map(f => ({
      id: f.id, status: f.status, updatedAt: f.updatedAt, planRevision: f.planRevision,
      legs: f.legs.map(l => ({
        id: l.id, kind: l.kind, status: l.status, attempt: l.attempt, operationId: l.operationId,
        receipt: l.receipt && {
          id: l.receipt.id, adapter: l.receipt.adapter, status: l.receipt.status,
          artifactDigest: l.receipt.artifactDigest,
        },
      })),
    })) ?? frame.flights,
    reports: frame.reports?.map(r => ({
      runId: r.runId, reportId: r.reportId, status: r.status, complete: r.complete,
      inventoryComplete: r.inventoryComplete, canonicalCases: r.canonicalCases,
      temporaryCases: r.temporaryCases,
    })) ?? frame.reports,
    output: frame.output.map(({ runId, sequence, status, at }) => ({ runId, sequence, status, at })),
  });
}

// A consumer owns one observer per trusted, published candidate. Never attach a
// previous attempt, a checkpoint or a similarly named repository to this head.
export function watchPipeline(candidate: Pick<PipelineDetail, "itemId" | "attemptId" | "sha">) {
  let seen: ReturnType<typeof observePipeline>["seen"] | undefined;

  return (detail: PipelineDetail): "unrelated" | "baseline" | "changed" | "unchanged" => {
    if (detail.itemId !== candidate.itemId || detail.attemptId !== candidate.attemptId ||
        detail.sha !== candidate.sha) return "unrelated";

    const result = observePipeline(seen, {
      ...detail, type: "pipeline", output: detail.output.map(o => ({ ...o, lines: [] })),
    });

    const first = !seen;
    seen = result.seen;

    return first ? "baseline" : result.changes.length ? "changed" : "unchanged";
  };
}
