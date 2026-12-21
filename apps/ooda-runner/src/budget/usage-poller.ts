/**
 * Drains CLIProxyAPI's usage queue into the token ledger and ships running
 * totals to the gateway (BOB-76).
 *
 * The queue pops records destructively and keeps them only ~60s by default, so
 * this polls well inside that window and treats a longer gap between
 * successful drains as possible data loss (`gapsOver45s`). The ledger is
 * spooled to disk after every drain, so a runner restart resumes where it
 * stopped; the spool holds no keys.
 *
 * Messages carry absolute totals. Only changes are sent normally, and the
 * last few hours are resent periodically, which repairs anything `send`
 * dropped while the socket was down. A `send` that reports failure (returns
 * or resolves to false, or throws) leaves the changes queued for the next tick.
 *
 * Only one process may drain a proxy's queue, because a pop is destructive.
 * Production drains it on the proxy host (the labnuc collector, see
 * collector.ts); runners there set `drainQueue: false` and only ship the
 * run-to-agent-session links they observe.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { describeManagementStatus, managementFetch, MANAGEMENT_PATHS } from "../proxy-management";
import { UsageLedger, type UsageLedgerState, type UsageQueueRecord } from "./usage-ledger";

export interface UsagePollerOptions {
  /** Proxy base URL (CLIPROXY_BASE_URL). */
  baseUrl: string;
  /** CLIPROXY_MANAGEMENT_KEY; without it the poller is inert. */
  managementKey?: string;
  /** This host's proxy API keys; requests made with them are Bob's. */
  bobApiKeys: readonly string[];
  /** Bob's server-side inference keys; requests made with them are `server`. */
  serverApiKeys?: readonly string[];
  spoolPath: string;
  /** False when another process drains the queue: only session links are shipped. Default true. */
  drainQueue?: boolean;
  /** Deliver one budget_usage message. Returning or resolving to false (or throwing) means not delivered. */
  send: (message: Record<string, unknown>) => void | boolean | Promise<void | boolean>;
  isConnected: () => boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  batchSize?: number;
  maxBatchesPerTick?: number;
  resendEveryMs?: number;
  resendWindowMs?: number;
  timeoutMs?: number;
  log?: (line: Record<string, unknown>) => void;
  /** Weighted-token ceiling per Bob run; above it `onRunaway` fires once for that run. Off when unset. */
  runWeightedTokenCap?: number;
  onRunaway?: (bobSessionId: string, weightedTokens: number) => void;
}

const GAP_WARN_MS = 45_000;

export class UsagePoller {
  private readonly ledger: UsageLedger;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private sentRevision = 0;
  private lastFullResendAt = 0;
  private lastDrainAt?: number;
  private lastError?: string;
  private gaps = 0;
  private sendFailures = 0;
  private lastSentAt?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private readonly flaggedRuns = new Set<string>();

  constructor(private readonly options: UsagePollerOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.ledger = this.loadSpool();
    // A restarted runner has not told this gateway connection anything yet.
    this.lastFullResendAt = 0;
  }

  private get drains(): boolean {
    return this.options.drainQueue !== false;
  }

  private get enabled(): boolean {
    return !this.drains || Boolean(this.options.managementKey);
  }

  private loadSpool(): UsageLedger {
    const ledgerOptions = { bobApiKeys: this.options.bobApiKeys, serverApiKeys: this.options.serverApiKeys ?? [] };
    try {
      const state = JSON.parse(readFileSync(this.options.spoolPath, "utf8")) as UsageLedgerState;
      return UsageLedger.restore(ledgerOptions, state);
    } catch {
      return new UsageLedger(ledgerOptions);
    }
  }

  private writeSpool(): void {
    const path = this.options.spoolPath;
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.ledger.toJSON()), { mode: 0o600 });
    renameSync(temp, path);
  }

  /** Pop every queued record. Returns how many were ingested. */
  async drain(): Promise<number> {
    if (!this.enabled || !this.drains) return 0;
    const base = this.options.baseUrl.replace(/\/+$/, "");
    const batchSize = this.options.batchSize ?? 500;
    const maxBatches = this.options.maxBatchesPerTick ?? 20;
    let total = 0;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const response = await managementFetch({
        baseUrl: base,
        managementKey: this.options.managementKey ?? "",
        path: MANAGEMENT_PATHS.usageQueue,
        query: { count: batchSize },
        fetch: this.fetchImpl,
        timeoutMs: this.options.timeoutMs ?? 8_000,
      });
      if (!response.ok) throw new Error(`usage queue: ${describeManagementStatus(response.status)}`);
      const records = (await response.json()) as UsageQueueRecord[] | null;
      const list = Array.isArray(records) ? records : [];
      this.ledger.ingest(list);
      total += list.length;
      if (list.length < batchSize) break;
    }
    return total;
  }

  /** One cycle: drain, spool, prune, and send what changed. Never throws. */
  async tick(): Promise<void> {
    if (!this.enabled) return;
    const now = this.now();
    if (!this.drains) {
      await this.flush(now);
      return;
    }
    try {
      const drained = await this.drain();
      if (this.lastDrainAt !== undefined && now.getTime() - this.lastDrainAt > GAP_WARN_MS) {
        this.gaps += 1;
        this.options.log?.({ step: "budget-usage", outcome: "gap", seconds: Math.round((now.getTime() - this.lastDrainAt) / 1000) });
      }
      this.lastDrainAt = now.getTime();
      this.lastError = undefined;
      this.ledger.prune(now);
      if (drained > 0) this.writeSpool();
      this.checkRunaways();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : "usage queue failed";
      this.options.log?.({ step: "budget-usage", outcome: "error", error: this.lastError });
    }
    await this.flush(now);
  }

  private async flush(now: Date): Promise<void> {
    if (!this.options.isConnected()) return;
    const resendEvery = this.options.resendEveryMs ?? 600_000;
    const full = now.getTime() - this.lastFullResendAt >= resendEvery;
    let buckets;
    let sessions;
    let links;
    if (full) {
      const cutoff = now.getTime() - (this.options.resendWindowMs ?? 3 * 3_600_000);
      buckets = this.ledger.buckets().filter((bucket) => Date.parse(bucket.hour) + 3_600_000 > cutoff);
      sessions = this.ledger.sessions().filter((session) => Date.parse(session.lastAt) > cutoff);
      links = this.ledger.links().filter((link) => Date.parse(link.linkedAt) > cutoff);
    } else {
      buckets = this.ledger.buckets({ since: this.sentRevision });
      sessions = this.ledger.sessions({ since: this.sentRevision });
      links = this.ledger.links({ since: this.sentRevision });
    }
    const revision = this.ledger.revision();
    if (buckets.length === 0 && sessions.length === 0 && links.length === 0) {
      if (full) this.lastFullResendAt = now.getTime();
      this.sentRevision = revision;
      return;
    }
    let delivered: boolean;
    try {
      delivered = (await this.options.send({ type: "budget_usage", buckets, sessions, ...(links.length ? { links } : {}) })) !== false;
    } catch (error) {
      delivered = false;
      this.options.log?.({ step: "budget-usage", outcome: "send-failed", error: error instanceof Error ? error.message : String(error) });
    }
    if (!delivered) {
      this.sendFailures += 1;
      return;
    }
    if (full) this.lastFullResendAt = now.getTime();
    this.sentRevision = revision;
    this.lastSentAt = now.getTime();
  }

  private checkRunaways(): void {
    const cap = this.options.runWeightedTokenCap;
    if (!cap || !this.options.onRunaway) return;
    for (const run of this.ledger.runawayRuns(cap)) {
      if (this.flaggedRuns.has(run.bobSessionId)) continue;
      this.flaggedRuns.add(run.bobSessionId);
      this.options.log?.({ step: "budget-usage", outcome: "runaway", run: run.bobSessionId, weightedTokens: Math.round(run.weightedTokens) });
      this.options.onRunaway(run.bobSessionId, run.weightedTokens);
    }
  }

  /** Link an agent CLI session to its Bob run; shipped with the next budget_usage. */
  linkSession(nativeSessionId: string, bobSessionId: string): void {
    this.ledger.linkSession(nativeSessionId, bobSessionId, this.now());
    try {
      this.writeSpool();
    } catch {
      // The link is still in memory and goes out with the next flush.
    }
  }

  status(): { lastDrainAt?: string; lastSentAt?: string; lastError?: string; gapsOver45s: number; sendFailures: number } {
    return {
      ...(this.lastDrainAt !== undefined ? { lastDrainAt: new Date(this.lastDrainAt).toISOString() } : {}),
      ...(this.lastSentAt !== undefined ? { lastSentAt: new Date(this.lastSentAt).toISOString() } : {}),
      lastError: this.lastError,
      gapsOver45s: this.gaps,
      sendFailures: this.sendFailures,
    };
  }

  start(): void {
    if (!this.enabled || this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      await this.tick();
      if (this.running) this.timer = setTimeout(loop, this.options.intervalMs ?? 15_000);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}
