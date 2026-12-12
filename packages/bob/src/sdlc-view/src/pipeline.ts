import type { ItemSnapshot, ThreadRef } from "./model";
import { stripTerminalControls } from "./attempt";

export interface AttemptOrigin {
  attemptId: string;
  thread: ThreadRef;
  commitSha?: string;
  publishedSha?: string;
}
export interface RunwayFlight {
  id: string;
  status: string;
  updatedAt: number;
  planRevision?: string;
  legs: Array<{
    id: string;
    kind?: string;
    status: string;
    attempt: number;
    operationId?: string;
    receipt?: { id: string; adapter: string; status: string; artifactDigest?: string };
  }>;
}
export interface VerifyReport {
  runId: string;
  reportId: string;
  status: string;
  complete: boolean;
  canonicalCases: number | null;
  temporaryCases?: number;
  inventoryComplete?: boolean;
}
export interface VerifyOutput {
  runId: string;
  sequence: number;
  status: "running" | "finished" | "interrupted";
  lines: string[];
  at: number;
}
export interface PipelineMessage {
  type: "pipeline";
  itemId: string;
  attemptId: string;
  sha: string;
  /** null means a configured provider did not answer. Absent means not connected. */
  flights?: RunwayFlight[] | null;
  reports?: VerifyReport[] | null;
  output: VerifyOutput[];
}

// Never infer a published candidate from the base revision, a receipt checkpoint or a prior attempt.
export function publishedHead(item: ItemSnapshot) {
  const { release, execution, currentAttemptId } = item;
  if (
    !execution ||
    item.agentRun?.runtime === "cloudflare" ||
    (currentAttemptId && currentAttemptId !== execution.attemptId)
  )
    return null;
  // A managed attempt may finish at execution without opening a release.
  // Once a release exists its current PR head supersedes the original receipt.
  if (release ? release.attemptId !== execution.attemptId : !currentAttemptId) return null;
  const head = release ? release.headSha : item.publishedSha;
  return head && /^[a-f0-9]{40}$/.test(head) ? head : null;
}
export function currentPipeline(item: ItemSnapshot, live?: PipelineMessage) {
  return live &&
    live.itemId === item.itemId &&
    live.attemptId === item.execution?.attemptId &&
    live.sha === publishedHead(item)
    ? live
    : undefined;
}
export function commitRows(item: ItemSnapshot) {
  const rows: Array<{ label: string; sha: string }> = [];
  const add = (label: string, sha?: string | null) => {
    if (sha && /^[a-f0-9]{40}$/.test(sha) && !rows.some((r) => r.sha === sha && r.label === label))
      rows.push({ label, sha });
  };
  if (item.agentRun?.runtime === "cloudflare") return rows;
  if (item.currentAttemptId && item.execution && item.currentAttemptId !== item.execution.attemptId)
    return rows;
  add("Checkpoint", item.checkpointSha);
  const head = publishedHead(item);
  if (item.publishedSha !== head) add("Initially published", item.publishedSha);
  for (const ref of item.evidenceRefs ?? []) {
    if (typeof ref !== "string") continue;
    const sha = ref.startsWith("commit:") ? ref.slice(7) : ref;
    if (sha !== item.checkpointSha && sha !== head && sha !== item.publishedSha) add("Evidence", sha);
  }
  if (head) {
    add("Published head", head);
    add("Approved", item.release?.approvedSha);
    add("Merged", item.release?.mergeSha);
  }
  return rows;
}

const record = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);
const text = (x: unknown) =>
  typeof x === "string" && x.length > 0 && x.length <= 256 && stripTerminalControls(x) === x;
export const isPipelineDigest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
export function parsePipeline(value: unknown): PipelineMessage | null {
  if (
    !record(value) ||
    value.type !== "pipeline" ||
    !text(value.itemId) ||
    !text(value.attemptId) ||
    typeof value.sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(value.sha)
  )
    return null;
  const { flights, reports, output } = value;
  if (
    flights != null &&
    (!Array.isArray(flights) ||
      flights.length > 8 ||
      !flights.every(
        (f) =>
          record(f) &&
          text(f.id) &&
          text(f.status) &&
          Number.isSafeInteger(f.updatedAt) &&
          (f.planRevision === undefined || isPipelineDigest(f.planRevision)) &&
          Array.isArray(f.legs) &&
          f.legs.length <= 24 &&
          f.legs.every(
            (l) =>
              record(l) &&
              text(l.id) &&
              text(l.status) &&
              Number.isSafeInteger(l.attempt) &&
              (l.kind === undefined || text(l.kind)) &&
              (l.receipt === undefined ||
                (record(l.receipt) &&
                  text(l.receipt.id) &&
                  text(l.receipt.adapter) &&
                  text(l.receipt.status) &&
                  (l.receipt.artifactDigest === undefined ||
                    isPipelineDigest(l.receipt.artifactDigest)))) &&
              (l.operationId === undefined || text(l.operationId)),
          ),
      ))
  )
    return null;
  if (
    reports != null &&
    (!Array.isArray(reports) ||
      reports.length > 12 ||
      !reports.every(
        (r) =>
          record(r) &&
          text(r.runId) &&
          text(r.reportId) &&
          text(r.status) &&
          typeof r.complete === "boolean" &&
          (r.inventoryComplete === undefined || typeof r.inventoryComplete === "boolean") &&
          (r.temporaryCases === undefined || Number.isSafeInteger(r.temporaryCases)) &&
          (r.canonicalCases === null || Number.isSafeInteger(r.canonicalCases)),
      ))
  )
    return null;
  if (
    !Array.isArray(output) ||
    output.length > 3 ||
    !output.every(
      (o) =>
        record(o) &&
        text(o.runId) &&
        Number.isSafeInteger(o.sequence) &&
        typeof o.at === "number" &&
        Number.isSafeInteger(o.at) &&
        o.at >= 0 &&
        o.at <= 8640000000000000 &&
        typeof o.status === "string" &&
        ["running", "finished", "interrupted"].includes(o.status) &&
        Array.isArray(o.lines) &&
        o.lines.length <= 40 &&
        o.lines.every((l) => l === "" || text(l)),
    )
  )
    return null;
  return value as unknown as PipelineMessage;
}

/** Shared presentation for web and native. Test output is separate from Verify receipts. */
interface ActivityRow {
  label: string;
  detail: string;
  lines?: string[];
}
export function activitySections(item: ItemSnapshot, live?: PipelineMessage) {
  const sections: Array<{ title: string; rows: ActivityRow[] }> = [];
  const add = (title: string, rows: ActivityRow[]) => {
    if (rows.length) sections.push({ title, rows });
  };
  add(
    "Previous T3 attempts",
    (item.attemptOrigins ?? []).map(({ attemptId, thread, commitSha, publishedSha }) => ({
      label: attemptId,
      detail: [
        thread.environmentId + " / " + thread.projectId + " / " + thread.threadId,
        thread.turnId && "turn " + thread.turnId,
        commitSha && "checkpoint " + commitSha,
        publishedSha && "published " + publishedSha,
      ]
        .filter(Boolean)
        .join(" · "),
    })),
  );
  add(
    "Commits",
    commitRows(item).map(({ label, sha }) => ({ label, detail: sha })),
  );
  const pipeline = currentPipeline(item, live);
  if (!pipeline) return sections;
  const { flights, reports, output } = pipeline;
  if (flights !== undefined)
    add(
      "Runway CI",
      flights?.length
        ? flights.map((f) => ({
            label: f.id + " · " + f.status,
            detail:
              f.legs
                .map((l) =>
                  [
                    l.kind && l.kind !== l.id ? l.kind : null,
                    l.id,
                    l.status,
                    "attempt " + l.attempt,
                    l.operationId,
                    l.receipt && l.receipt.adapter + " receipt " + l.receipt.id + " " + l.receipt.status,
                    l.receipt?.artifactDigest,
                  ]
                    .filter(Boolean)
                    .join(" · "),
                )
                .join("\n") || "No legs reported",
          }))
        : [{ label: flights === null ? "Runway unavailable" : "No matching flights", detail: "" }],
    );
  add(
    "Verify test output",
    output.map((o) => ({
      label: o.runId + " · " + o.status,
      detail: "Stream · " + new Date(o.at).toISOString(),
      lines: o.lines,
    })),
  );
  if (reports !== undefined)
    add(
      "Verify reports",
      reports?.length
        ? reports.map((r) => ({
            label: r.runId + " · " + r.status,
            detail: [
              r.reportId,
              r.complete ? "complete" : "incomplete",
              r.canonicalCases === null ? null : r.canonicalCases + " canonical cases",
              r.temporaryCases ? r.temporaryCases + " temporary cases" : null,
              r.inventoryComplete === false ? "incomplete inventory" : null,
            ]
              .filter(Boolean)
              .join(" · "),
          }))
        : [
            {
              label: reports === null ? "Verify reports unavailable" : "No matching recent reports",
              detail: "",
            },
          ],
    );
  return sections;
}
