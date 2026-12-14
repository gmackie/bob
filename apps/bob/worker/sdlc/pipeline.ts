import {
  publishedHead,
  isPipelineDigest,
  stripTerminalControls,
  type ExecutionTarget,
  type ItemSnapshot,
  type PipelineMessage,
  type RunwayFlight,
  type VerifyReport,
  type VerifyOutput,
  type TopologyRepo,
} from "@bob/sdlc-view";
import { z } from "zod";
import { fullRepoSlug, type FgEnv } from "./fg";
import { pipelinePublisher } from "./pipeline-events";
import { readCapped } from "./routes";

export interface PipelineEnv extends FgEnv {
  SDLC_EVENT_ORIGIN?: string;
  SDLC_EVENT_WRITER_KEYS?: string;
  SDLC_EDGE_INGEST_TOKEN?: string;
  SDLC_VERIFY_STREAM_KEYS?: string;
  SDLC_PIPELINES?: string;
  SDLC_EDGE_WORKSPACE_ID?: string;
  SDLC_RUNWAY_ORIGIN?: string;
  SDLC_RUNWAY_WORKSPACE?: string;
  SDLC_RUNWAY_TOKEN?: string;
  SDLC_RUNWAY_GATEKEEPER_TOKEN?: string;
  SDLC_VERIFY_ORIGIN?: string;
  SDLC_VERIFY_TOKEN?: string;
}

const ref = z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u);

const route = z.strictObject({
  workspaceId: ref,
  target: z.strictObject({
    environmentId: ref,
    projectId: ref,
    repository: z.strictObject({ integrationId: z.enum(["forgejo", "forgegraph"]), repositoryId: ref }),
  }),
  eventSource: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
});

type Mapping = { runway?: string; verify?: string; scope?: string; route?: z.infer<typeof route> };

function sameTarget(left: ExecutionTarget, right: ExecutionTarget) {
  return left.environmentId === right.environmentId && left.projectId === right.projectId &&
    left.repository.integrationId === right.repository.integrationId &&
    left.repository.repositoryId === right.repository.repositoryId;
}

type Read = (url: string, init: RequestInit) => Promise<Response>;
const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 256 && stripTerminalControls(v) === v;
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const mapConfig = (raw?: string, workspace?: string) => {
  const result = new Map<string, Mapping>();
  try {
    const parsed: unknown = JSON.parse(raw ?? "{}");
    if (obj(parsed))
      for (const [slug, m] of Object.entries(parsed)) {
        if (!obj(m) || !id(slug)) continue;
        const mapping: Mapping = {};

        // An incomplete scoped mapping must never turn into a legacy slug match.
        if ("target" in m || "workspaceId" in m || "eventSource" in m) {
          const parsedRoute = route.safeParse({ target: m.target, workspaceId: m.workspaceId, eventSource: m.eventSource });

          if (!parsedRoute.success || parsedRoute.data.workspaceId !== workspace) continue;
          mapping.route = parsedRoute.data;
        }

        if (id(m.runway)) mapping.runway = m.runway;
        if (id(m.verify) && id(m.scope)) {
          mapping.verify = m.verify;
          mapping.scope = m.scope;
        }
        if (mapping.runway || mapping.verify) result.set(slug, mapping);
      }
  } catch {
    /* invalid configuration cannot authorize a repository */
  }
  return result;
};

function flights(data: unknown, workspace: string, repository: string, sha: string): RunwayFlight[] {
  if (!Array.isArray(data)) throw new Error("Invalid flights");
  const rows: RunwayFlight[] = [];
  for (const f of data) {
    if (
      !obj(f) ||
      f.workspaceId !== workspace ||
      !obj(f.inputs) ||
      !obj(f.inputs.candidate) ||
      f.inputs.candidate.repositoryId !== repository ||
      f.inputs.candidate.headRevision !== sha ||
      !id(f.id) ||
      !id(f.status) ||
      !integer(f.updatedAt) ||
      !Array.isArray(f.legs)
    )
      continue;
    const plan = obj(f.plan) ? f.plan : undefined;
    const kinds = new Map<string, string>();
    if (Array.isArray(plan?.legs))
      for (const definition of plan.legs) {
        if (obj(definition) && id(definition.id) && id(definition.kind))
          kinds.set(definition.id, definition.kind);
      }
    const legs: RunwayFlight["legs"] = [];
    for (const leg of f.legs.slice(0, 24)) {
      if (!obj(leg) || !id(leg.id) || !obj(leg.current)) continue;
      const { attempt, status, operationId, receipt } = leg.current;
      if (!integer(attempt) || !id(status)) continue;
      const row: RunwayFlight["legs"][number] = { id: leg.id, attempt, status };
      const kind = kinds.get(leg.id);
      if (kind) row.kind = kind;
      if (id(operationId)) row.operationId = operationId;
      // Omit provider details, external references, clearances and historical attempts.
      if (
        obj(receipt) &&
        receipt.workspaceId === workspace &&
        receipt.runId === f.id &&
        receipt.legId === leg.id &&
        receipt.attempt === attempt &&
        id(operationId) &&
        receipt.operationId === operationId &&
        id(receipt.id) &&
        id(receipt.status) &&
        obj(receipt.adapter) &&
        id(receipt.adapter.id)
      ) {
        row.receipt = { id: receipt.id, adapter: receipt.adapter.id, status: receipt.status };
        if (obj(receipt.artifact) && isPipelineDigest(receipt.artifact.digest))
          row.receipt.artifactDigest = receipt.artifact.digest;
      }
      legs.push(row);
    }
    rows.push({
      id: f.id,
      status: f.status,
      updatedAt: f.updatedAt,
      legs,
      ...(isPipelineDigest(plan?.revision) ? { planRevision: plan.revision } : {}),
    });
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);
}
function reports(data: unknown, repository: string, scope: string, sha: string): VerifyReport[] {
  if (!obj(data) || !Array.isArray(data.reports)) throw new Error("Invalid reports");
  const rows: VerifyReport[] = [];
  for (const r of data.reports) {
    if (
      !obj(r) ||
      r.repositoryId !== repository ||
      r.scopeId !== scope ||
      r.sourceRevision !== sha ||
      !id(r.reportId) ||
      !id(r.runId) ||
      !id(r.status) ||
      typeof r.complete !== "boolean"
    )
      continue;
    rows.push({
      runId: r.runId,
      reportId: r.reportId,
      status: r.status,
      complete: r.complete,
      ...(typeof r.inventoryComplete === "boolean" ? { inventoryComplete: r.inventoryComplete } : {}),
      ...(integer(r.temporaryCases) ? { temporaryCases: r.temporaryCases } : {}),
      canonicalCases: integer(r.canonicalCases) ? r.canonicalCases : null,
    });
  }
  return rows.slice(0, 12);
}

type CacheEntry = {
  until: number;
  promise: Promise<RunwayFlight[] | VerifyReport[] | null>;
  value?: RunwayFlight[] | VerifyReport[] | null;
};

// One instance per workspace DO. Share in-flight reads across watchers without retaining
// full upstream flight objects, credentials, clearances or report payloads in snapshots.
export class PipelineSource {
  private readonly publishEvent: ReturnType<typeof pipelinePublisher>;
  private readonly mappings: Map<string, Mapping>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(
    private env: PipelineEnv,
    private send: Read = (url, init) => fetch(url, init),
    private now = Date.now,
  ) {
    this.mappings = mapConfig(env.SDLC_PIPELINES, env.SDLC_EDGE_WORKSPACE_ID);
    this.publishEvent = pipelinePublisher(env, send);
  }

  publish(slug: string, message: PipelineMessage, current: () => boolean) {
    const source = this.mappings.get(slug)?.route?.eventSource;

    if (!source) return;

    for (const [other, mapping] of this.mappings) {
      if (other !== slug && mapping.route?.eventSource === source) return;
    }

    return this.publishEvent(source, message, current);
  }

  // Stream frames replace a bounded tail. They never enter the ledger or a gate decision.
  private tails = new Map<string, { slug: string; sha: string; output: VerifyOutput }>();
  ingest(slug: string, frame: unknown): frame is { sha: string } {
    const mapping = this.mappings.get(slug);
    if (
      !mapping?.verify ||
      !obj(frame) ||
      frame.repositoryId !== mapping.verify ||
      frame.scopeId !== mapping.scope ||
      !id(frame.sha) ||
      !/^[0-9a-f]{40}$/.test(frame.sha) ||
      !id(frame.runId) ||
      !integer(frame.sequence) ||
      (frame.status !== "running" && frame.status !== "finished" && frame.status !== "interrupted") ||
      !Array.isArray(frame.lines) ||
      frame.lines.length > 40 ||
      !frame.lines.every((v) => typeof v === "string")
    )
      return false;
    const { sha, runId, sequence, status } = frame;
    const key = JSON.stringify([slug, sha, runId]);
    const previous = this.tails.get(key)?.output;
    if (previous && (sequence <= previous.sequence || previous.status !== "running")) return false;
    const lines = frame.lines.map((line) => {
      const clean = stripTerminalControls(line).replace(/\t/g, "  ");
      if (
        /authorization|bearer\s|(?:token|secret|passw(?:or)?d|api[_-]?key|cookie)\s*[:=]|-----BEGIN|(?:gh[oprsu]|github_pat|sk)[_-][\w-]{12,}/i.test(
          clean,
        )
      )
        return "[redacted]";
      return clean.slice(0, 240);
    });
    this.tails.delete(key);
    if (this.tails.size >= 128) this.tails.delete(this.tails.keys().next().value!);
    this.tails.set(key, { slug, sha, output: { runId, sequence, status, lines, at: this.now() } });
    return true;
  }
  private output(slug: string, sha: string) {
    const result: VerifyOutput[] = [];
    for (const [key, entry] of this.tails) {
      const age = this.now() - entry.output.at;
      if (age > 300000) {
        this.tails.delete(key);
        continue;
      }
      if (entry.slug !== slug || entry.sha !== sha) continue;
      const o = entry.output;
      result.unshift(age > 60000 && o.status === "running" ? { ...o, status: "interrupted" } : o);
    }
    return result.slice(0, 3);
  }
  private async get(origin: string | undefined, path: string, token: string | undefined, pdp?: string) {
    if (!origin || !token) throw new Error("Not configured");
    const url = new URL(origin);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new Error("Invalid origin");
    const key = url.origin + path;
    const existing = this.pending.get(key);
    if (existing) return existing;
    const work = (async () => {
      const response = await this.send(key, {
        method: "GET",
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json",
          ...(pdp ? { "x-gatekeeper-authorization": "Bearer " + pdp } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error("Provider unavailable");
      const bytes = await readCapped(response.body, 4 * 1024 * 1024);
      if (!bytes) throw new Error("Oversized response");
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    })();
    this.pending.set(key, work);
    try {
      return await work;
    } finally {
      this.pending.delete(key);
    }
  }
  private cached<A extends RunwayFlight[] | VerifyReport[]>(
    key: string,
    cachedOnly: boolean,
    load: () => Promise<A>,
  ): Promise<A | null> | A | null {
    const hit = this.cache.get(key);

    // Runner traffic cannot trigger or wait for provider reads. Only unconfigured
    // providers are absent. A configured provider with no answer is unavailable.
    if (cachedOnly) {
      // SAFETY: distinct prefixes bind each cache key to its provider's result type.
      return (hit?.value ?? null) as A | null;
    }

    if (hit && this.now() < hit.until) return hit.promise as Promise<A | null>;
    const promise = load().catch(() => null);
    if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
    const entry: CacheEntry = { until: this.now() + 20000, promise, value: hit?.value };
    this.cache.set(key, entry);
    void promise.then((value) => {
      entry.value = value;
    });
    return promise;
  }
  match(item: ItemSnapshot, topology: TopologyRepo[]) {
    const sha = publishedHead(item);
    const target = item.execution?.target;

    if (!sha || !target?.repository) return null;

    const matches = [...this.mappings].filter(([, m]) => m.route && sameTarget(m.route.target, target));

    if (matches.length > 1) return null;

    if (matches[0]) return { sha, slug: matches[0][0], mapping: matches[0][1] };

    const slug = fullRepoSlug(target.repository, topology);
    const mapping = slug && this.mappings.get(slug);

    if (!mapping || mapping.route || !slug) return null;

    return { sha, slug, mapping };
  }
  async read(
    item: ItemSnapshot,
    topology: TopologyRepo[],
    cachedOnly = false,
  ): Promise<PipelineMessage | null> {
    const match = this.match(item, topology);
    if (!match) return null;
    const { sha, slug, mapping: m } = match;
    const e = this.env,
      ws = e.SDLC_RUNWAY_WORKSPACE;
    const [runs, receipts] = await Promise.all([
      m.runway
        ? this.cached("runway:" + slug + ":" + sha, cachedOnly, async () => {
            if (!e.SDLC_RUNWAY_GATEKEEPER_TOKEN || !ws || ws === "." || ws === "..")
              throw new Error("Missing workspace");
            return flights(
              await this.get(
                e.SDLC_RUNWAY_ORIGIN,
                "/api/v1/workspaces/" + encodeURIComponent(ws) + "/flights",
                e.SDLC_RUNWAY_TOKEN,
                e.SDLC_RUNWAY_GATEKEEPER_TOKEN,
              ),
              ws,
              m.runway!,
              sha,
            );
          })
        : undefined,
      m.verify
        ? this.cached("verify:" + slug + ":" + sha, cachedOnly, async () => {
            const params = new URLSearchParams({
              repositoryId: m.verify!,
              scopeId: m.scope!,
              limit: "50",
            });
            return reports(
              await this.get(e.SDLC_VERIFY_ORIGIN, "/api/v1/reports?" + params, e.SDLC_VERIFY_TOKEN),
              m.verify!,
              m.scope!,
              sha,
            );
          })
        : undefined,
    ]);
    return {
      type: "pipeline",
      itemId: item.itemId,
      attemptId: item.execution!.attemptId,
      sha,
      flights: runs,
      reports: receipts,
      output: this.output(slug, sha),
    };
  }
}
