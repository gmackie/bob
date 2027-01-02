import { createHash } from "node:crypto";
import { tracedFetch } from "@gmacko/core/telemetry/deep";
import {
  getTraceReference,
  validateTraceCarrier,
} from "@gmacko/core/telemetry/deep";
/**
 * Reports runner work to the Bob backend via its public run API so runs are
 * monitorable (status) and reviewable (streamed output) in the Bob dashboard.
 *
 * This is best-effort and MUST NOT affect execution: every call is wrapped so a
 * reporting failure (network, auth, bob down) only logs a warning and never
 * throws into the runner's hot path.
 *
 * REST contract (see apps/bob/src/app/api/v1/runs):
 *   POST  /api/v1/runs                  { workItemId, workspaceId, agentType, agentConfig? } -> { id }
 *   PATCH /api/v1/runs/:runId           { status, summary? }
 *   POST  /api/v1/runs/:runId/artifacts { type, storageKey, metadata? }
 * Auth: Authorization: Bearer <bob api key>.
 */

export interface BobRunReporterConfig {
  /** Base URL of the Bob app, e.g. https://bob.blder.bot */
  baseUrl?: string;
  /** Bob API key (bob_live_...) with write permission */
  apiKey?: string;
  /** Bob workspace id to record runs under */
  workspaceId?: string;
  /** Waits before each retry of a run's last log. */
  retryDelaysMs?: readonly number[];
}

/** Keep inline log payloads bounded — full output is tailed, not unbounded. */
const MAX_LOG_CHARS = 60_000;

/** A run's logs wait for each other, so a request that never ends must not hold up the last one. */
const REQUEST_TIMEOUT_MS = 30_000;

const LOG_INTERVAL_MS = 10_000;

export class BobRunReporter {
  private readonly baseUrl: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly workspaceId: string | undefined;
  readonly enabled: boolean;
  /** Hash of the last log Bob accepted, per open run. */
  private readonly acceptedLogs = new Map<string, string>();
  /** Newest log and last upload per open run. Bob keeps whichever log arrives last. */
  private readonly newestLogs = new Map<string, string>();
  private readonly logUploads = new Map<string, Promise<void>>();
  /** Runs that Bob has closed, although their agent may still be printing. */
  private readonly closedRuns = new Set<string>();
  private readonly retryDelaysMs: readonly number[];
  private lastSequence = 0;

  constructor(config: BobRunReporterConfig) {
    this.baseUrl = config.baseUrl?.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.workspaceId = config.workspaceId;
    this.retryDelaysMs = config.retryDelaysMs ?? [2_000, 5_000];
    this.enabled = Boolean(this.baseUrl && this.apiKey && this.workspaceId);
    if (!this.enabled) {
      console.log(
        "[bob-report] disabled (set BOB_API_URL, BOB_API_KEY, BOB_WORKSPACE_ID to enable)",
      );
    }
  }

  private async call(
    method: "POST" | "PATCH",
    path: string,
    body: unknown,
    retryDelaysMs: readonly number[] = [],
  ): Promise<any | null> {
    if (!this.enabled) return null;
    const [delay, ...laterDelays] = retryDelaysMs;
    const retry = async () => {
      if (delay === undefined) return null;
      await new Promise((resolve) => setTimeout(resolve, delay));
      return this.call(method, path, body, laterDelays);
    };
    try {
      const res = await tracedFetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }, { service: "bob", baseUrl: this.baseUrl! });
      if (!res.ok) {
        console.warn(`[bob-report] ${method} ${path} -> ${res.status}`);
        // Bob refused it for good, unless it was busy or failing.
        return res.status >= 500 || res.status === 429 ? await retry() : null;
      }
      return await res.json().catch(() => ({}));
    } catch (err) {
      console.warn(`[bob-report] ${method} ${path} failed:`, err);
      return await retry();
    }
  }

  /**
   * Open a run and mark it running. Returns the bob run id, or null if
   * reporting is disabled or the call failed (callers treat null as a no-op).
   */
  async startRun(input: {
    workItemId: string;
    agentType: string;
    title?: string;
    agentConfig?: Record<string, unknown>;
  }): Promise<string | null> {
    if (!this.enabled) return null;
    const created = await this.call("POST", "/api/v1/runs", {
      workItemId: input.workItemId,
      workspaceId: this.workspaceId,
      agentType: input.agentType,
      agentConfig: { title: input.title, ...input.agentConfig },
    });
    const runId: string | undefined = created?.id;
    if (!runId) return null;
    await this.call("PATCH", `/api/v1/runs/${runId}`, { status: "running" });
    const trace = getTraceReference();
    if (trace) await this.pushTrace(runId, trace);
    return runId;
  }

  /** No request content or untrusted viewer URL is included in a trace artifact. */
  async pushTrace(
    runId: string | null,
    trace: { traceId: string; spanId: string; sampled: boolean },
  ): Promise<void> {
    if (
      !runId ||
      !this.enabled ||
      !validateTraceCarrier({
        traceparent: `00-${trace.traceId}-${trace.spanId}-${trace.sampled ? "01" : "00"}`,
      })
    )
      return;
    await this.call("POST", `/api/v1/runs/${runId}/artifacts`, {
      type: "test-report",
      storageKey: `trace:${runId}:${trace.traceId}:${trace.spanId}`,
      metadata: {
        kind: "trace_reference",
        traceId: trace.traceId,
        spanId: trace.spanId,
        sampled: trace.sampled,
        captureState: trace.sampled ? "pending" : "sampled_out",
      },
    });
  }

  /**
   * Attach the current output as a `log` artifact so it's reviewable mid-run.
   * Output is stored inline in artifact metadata (tailed to MAX_LOG_CHARS) so
   * no blob storage is required.
   */
  /**
   * Links back to what the run is for (BOB-129), e.g. the LevelForge turn a
   * visual review belongs to. Recorded like trace references: an artifact
   * whose metadata.kind says how the run page shows it.
   */
  async pushLinks(
    runId: string | null,
    links: readonly { label: string; url: string }[],
  ): Promise<void> {
    if (!runId || !this.enabled) return;
    for (const [index, link] of links.entries()) {
      await this.call("POST", `/api/v1/runs/${runId}/artifacts`, {
        type: "file-snapshot",
        storageKey: `link:${runId}:${index}`,
        metadata: { kind: "link", label: link.label, url: link.url },
      });
    }
  }

  async pushLog(runId: string | null, output: string): Promise<void> {
    if (!runId) return;
    await this.queueLog(runId, output, this.retryDelaysMs);
  }

  /**
   * Uploads a running agent's output every few seconds. Returns a function that
   * stops it. It also stops once Bob says that the run is closed: a hung agent
   * can keep printing for days (BOB-244). pushLog still sends the last log.
   */
  streamLog(runId: string, read: () => string): () => void {
    let uploading = false;
    const timer = setInterval(() => {
      if (this.closedRuns.has(runId)) return clearInterval(timer);
      // Uploads that pile up while Bob is slow would hold up the last log.
      if (uploading) return;
      uploading = true;
      void this.queueLog(runId, read(), []).finally(() => { uploading = false; });
    }, LOG_INTERVAL_MS);
    return () => clearInterval(timer);
  }

  private async queueLog(runId: string, output: string, retryDelaysMs: readonly number[]): Promise<void> {
    if (!this.enabled || !output) return;
    this.newestLogs.set(runId, output);
    const upload = (this.logUploads.get(runId) ?? Promise.resolve()).then(() => this.sendNewestLog(runId, retryDelaysMs));
    this.logUploads.set(runId, upload);
    await upload;
  }

  private async sendNewestLog(runId: string, retryDelaysMs: readonly number[]): Promise<void> {
    const output = this.newestLogs.get(runId);
    if (output === undefined) return;
    const tail =
      output.length > MAX_LOG_CHARS ? output.slice(-MAX_LOG_CHARS) : output;
    // Every upload adds a row, and callers flush on a timer. A hung agent once
    // stored the same log tens of thousands of times (BOB-244).
    const hash = createHash("sha256").update(tail).digest("hex");
    if (this.acceptedLogs.get(runId) === hash) return;
    // An upload that timed out here can still reach Bob after a newer one. The
    // clock keeps the number growing when the runner restarts.
    this.lastSequence = Math.max(Date.now(), this.lastSequence + 1);
    const accepted = await this.call("POST", `/api/v1/runs/${runId}/artifacts`, {
      type: "log",
      storageKey: `inline:${runId}:log`,
      metadata: { content: tail, truncated: output.length > MAX_LOG_CHARS, sequence: this.lastSequence },
    }, retryDelaysMs);
    if (accepted === null) return;
    this.acceptedLogs.set(runId, hash);
    if (accepted.runClosed === true) this.closedRuns.add(runId);
    else this.closedRuns.delete(runId);
  }

  /** Attach a unified diff as a `diff` artifact (inline in metadata). */
  async pushDiff(runId: string | null, diff: string): Promise<void> {
    if (!runId || !this.enabled || !diff) return;
    const tail =
      diff.length > MAX_LOG_CHARS ? diff.slice(-MAX_LOG_CHARS) : diff;
    await this.call("POST", `/api/v1/runs/${runId}/artifacts`, {
      type: "diff",
      storageKey: `inline:${runId}:diff`,
      metadata: { content: tail, truncated: diff.length > MAX_LOG_CHARS },
    });
  }

  /** Close the run with a terminal status and a short summary. */
  async finishRun(
    runId: string | null,
    status: "completed" | "failed",
    summary?: Record<string, unknown>,
  ): Promise<void> {
    if (!runId || !this.enabled) return;
    for (const logs of [this.acceptedLogs, this.newestLogs, this.logUploads, this.closedRuns]) logs.delete(runId);
    await this.call("PATCH", `/api/v1/runs/${runId}`, { status, summary });
    const trace = getTraceReference();
    if (trace) await this.pushTrace(runId, trace);
  }
}

/** Build a reporter from the standard runner env vars. */
export function bobRunReporterFromEnv(): BobRunReporter {
  return new BobRunReporter({
    baseUrl: process.env.BOB_API_URL,
    apiKey: process.env.BOB_API_KEY,
    workspaceId: process.env.BOB_WORKSPACE_ID,
  });
}
