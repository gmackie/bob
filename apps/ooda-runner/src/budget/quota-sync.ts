/**
 * Quota sync: the proxy host's quota poller → Bob's meter samples.
 *
 * Header meters move only when an account serves a request, so an idle
 * account's numbers go stale. The fork's usage-insights poller reads every
 * account's quota every 5 minutes and keeps the history. Every 5 minutes this
 * pulls what it recorded since the last cursor (`GET
 * /v8/management/usage-insights/quotas`, contract §4) and ships the readings to
 * the gateway as meter samples with source = poller, keyed by auth_index.
 *
 * - The first run imports the history since 2026-10-28, once.
 * - The cursor is persisted after every page, so a restart resumes instead of
 *   re-importing. A resend is harmless: samples are stored once per reading.
 * - Rows the poller could not map to an account (auth_index null) are skipped
 *   and counted, never guessed. Rows without a percentage are skipped too.
 * - Until the fork is deployed the route answers 404 (or 503 while the worker
 *   is down): the sync logs that once and waits, quietly.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { parseQuotaPage, pollerWindowName, type BudgetQuotaSampleWire, type ProxyAccountWire } from "@bob/ws";

import { managementFetch, MANAGEMENT_PATHS } from "../proxy-management";

/** When the fork's poller started recording (plan Phase 0). */
export const QUOTA_HISTORY_START = "2026-10-28T00:00:00.000Z";

export interface QuotaSyncState {
  /** Lower bound of the current pass (RFC3339). */
  since: string;
  /** Mid-pass position; absent between passes. */
  cursor?: string;
  /** Newest observation seen in the current pass; becomes `since` when it ends. */
  highWater?: string;
  /** When the one-time history import finished. */
  importedAt?: string;
  /** Rows skipped because the poller had no auth_index for them, all time. */
  unmapped: number;
  /** Rows skipped because they carried no percentage, all time. */
  empty: number;
  lastSyncAt?: string;
}

export interface QuotaSyncOptions {
  baseUrl: string;
  /** CLIPROXY_MANAGEMENT_KEY; without it the sync is inert. */
  managementKey?: string;
  statePath: string;
  /** Deliver one budget_quota message; false (or a throw) means not delivered, and the cursor stays. */
  send: (message: { type: "budget_quota"; samples: BudgetQuotaSampleWire[] }) => void | boolean | Promise<void | boolean>;
  isConnected: () => boolean;
  /** The accounts from the last heartbeat: auth_index → the runner's account id. */
  accounts: () => readonly ProxyAccountWire[];
  fetch?: typeof fetch;
  now?: () => Date;
  intervalMs?: number;
  pageLimit?: number;
  maxPagesPerTick?: number;
  log?: (line: Record<string, unknown>) => void;
}

export type QuotaSyncAvailability = "unknown" | "ok" | "unavailable" | "error";

const DEFAULT_INTERVAL_MS = 5 * 60_000;
/** While the history import has pages left, the next tick comes sooner. */
const CATCH_UP_DELAY_MS = 5_000;

export class QuotaSync {
  private state: QuotaSyncState;
  private availability: QuotaSyncAvailability = "unknown";
  private lastError?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: QuotaSyncOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.state = this.loadState();
  }

  private loadState(): QuotaSyncState {
    try {
      const raw = JSON.parse(readFileSync(this.options.statePath, "utf8")) as Partial<QuotaSyncState>;
      const since = typeof raw.since === "string" && Number.isFinite(Date.parse(raw.since)) ? raw.since : QUOTA_HISTORY_START;
      return {
        since,
        ...(typeof raw.cursor === "string" && raw.cursor ? { cursor: raw.cursor } : {}),
        ...(typeof raw.highWater === "string" ? { highWater: raw.highWater } : {}),
        ...(typeof raw.importedAt === "string" ? { importedAt: raw.importedAt } : {}),
        unmapped: Number.isSafeInteger(raw.unmapped) ? (raw.unmapped as number) : 0,
        empty: Number.isSafeInteger(raw.empty) ? (raw.empty as number) : 0,
        ...(typeof raw.lastSyncAt === "string" ? { lastSyncAt: raw.lastSyncAt } : {}),
      };
    } catch {
      return { since: QUOTA_HISTORY_START, unmapped: 0, empty: 0 };
    }
  }

  private saveState(): void {
    const path = this.options.statePath;
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600 });
    renameSync(temp, path);
  }

  private setAvailability(next: QuotaSyncAvailability, detail?: string): void {
    if (next !== this.availability) {
      this.options.log?.({ step: "quota-sync", outcome: next, ...(detail ? { detail } : {}) });
    }
    this.availability = next;
    this.lastError = next === "error" ? detail : undefined;
  }

  /**
   * One pass: page through what the poller recorded since the last cursor.
   * Returns true when pages are left (the history import is still catching up).
   * Never throws.
   */
  async tick(): Promise<boolean> {
    if (!this.options.managementKey || !this.options.isConnected()) return false;
    const limit = this.options.pageLimit ?? 1_000;
    const maxPages = this.options.maxPagesPerTick ?? 20;
    const byAuthIndex = new Map<string, string>();
    for (const account of this.options.accounts()) {
      if (account.ref?.authIndex) byAuthIndex.set(account.ref.authIndex, account.id);
    }

    for (let page = 0; page < maxPages; page += 1) {
      let response: Response;
      try {
        response = await managementFetch({
          baseUrl: this.options.baseUrl,
          managementKey: this.options.managementKey,
          path: MANAGEMENT_PATHS.quotaHistory,
          query: { since: this.state.since, cursor: this.state.cursor, limit },
          fetch: this.fetchImpl,
          timeoutMs: 15_000,
        });
      } catch (error) {
        this.setAvailability("error", error instanceof Error ? error.message : "request failed");
        return false;
      }
      // Not deployed yet (404), or its worker is down (503): wait quietly.
      if (response.status === 404 || response.status === 503) {
        this.setAvailability("unavailable", `HTTP ${response.status}`);
        return false;
      }
      // A cursor the proxy no longer accepts: restart the pass from `since`.
      if (response.status === 400 && this.state.cursor) {
        delete this.state.cursor;
        delete this.state.highWater;
        this.saveState();
        continue;
      }
      if (!response.ok) {
        this.setAvailability("error", `HTTP ${response.status}`);
        return false;
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      const parsed = parseQuotaPage(body);
      if (!parsed) {
        this.setAvailability("error", "unreadable quota page");
        return false;
      }
      this.setAvailability("ok");

      const samples: BudgetQuotaSampleWire[] = [];
      let unmapped = 0;
      let empty = 0;
      let highWater = this.state.highWater;
      for (const row of parsed.observations) {
        if (!highWater || row.observedAt > highWater) highWater = row.observedAt;
        if (!row.authIndex) {
          unmapped += 1;
          continue;
        }
        if (row.usedPercent === null) {
          empty += 1;
          continue;
        }
        const minutes = row.periodSeconds && row.periodSeconds > 0 ? Math.round(row.periodSeconds / 60) : undefined;
        samples.push({
          accountId: byAuthIndex.get(row.authIndex) ?? row.authIndex,
          authIndex: row.authIndex,
          provider: row.provider,
          window: pollerWindowName(row.provider, row.pool, row.periodSeconds),
          ...(minutes ? { windowMinutes: minutes } : {}),
          usedPercent: row.usedPercent,
          ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
          observedAt: row.observedAt,
        });
      }

      if (samples.length > 0) {
        let delivered: boolean;
        try {
          delivered = (await this.options.send({ type: "budget_quota", samples })) !== false;
        } catch {
          delivered = false;
        }
        // Not delivered: keep the cursor, and this page comes again next tick.
        if (!delivered) return false;
      }

      this.state.unmapped += unmapped;
      this.state.empty += empty;
      this.state.lastSyncAt = this.now().toISOString();
      if (parsed.nextCursor) {
        this.state.cursor = parsed.nextCursor;
        if (highWater) this.state.highWater = highWater;
        this.saveState();
        continue;
      }
      // End of the pass: the next one starts at the newest reading seen. Readings
      // at exactly that instant come again and are stored once.
      if (highWater && highWater > this.state.since) this.state.since = highWater;
      delete this.state.cursor;
      delete this.state.highWater;
      this.state.importedAt ??= this.now().toISOString();
      this.saveState();
      return false;
    }
    return true;
  }

  status(): { availability: QuotaSyncAvailability; since: string; importedAt?: string; unmapped: number; empty: number; lastSyncAt?: string; lastError?: string } {
    return {
      availability: this.availability,
      since: this.state.since,
      ...(this.state.importedAt ? { importedAt: this.state.importedAt } : {}),
      unmapped: this.state.unmapped,
      empty: this.state.empty,
      ...(this.state.lastSyncAt ? { lastSyncAt: this.state.lastSyncAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  start(): void {
    if (!this.options.managementKey || this.running) return;
    this.running = true;
    const loop = async () => {
      if (!this.running) return;
      const more = await this.tick();
      if (this.running) this.timer = setTimeout(loop, more ? CATCH_UP_DELAY_MS : (this.options.intervalMs ?? DEFAULT_INTERVAL_MS));
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
  }
}
