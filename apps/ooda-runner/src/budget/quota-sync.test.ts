import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { BudgetQuotaSampleWire, ProxyAccountWire } from "@bob/ws";

import { QUOTA_HISTORY_START, QuotaSync } from "./quota-sync";

// Pages of GET /v8/management/usage-insights/quotas as the fork serves them
// (contract §4), with fake values.

const IDX = "0123456789abcdef";
const accounts: ProxyAccountWire[] = [
  { id: "claude-a.json", provider: "claude", label: "a…@x", status: "ready", requests24h: { success: 0, failed: 0 }, ref: { name: "claude-a.json", authIndex: IDX } },
];

const obs = (over: Record<string, unknown>) => ({
  auth_index: IDX,
  provider: "claude",
  pool: "seven_day",
  observed_at: "2026-10-28T00:05:00Z",
  used_percent: 10,
  resets_at: "2026-11-03T00:00:00Z",
  period_seconds: 604800,
  scope: "seven_day",
  ...over,
});

type Page = { status?: number; body?: unknown };

describe("QuotaSync", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bob-quota-sync-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function harness(pages: Page[] | ((url: URL) => Page), opts: { deliver?: boolean } = {}) {
    const urls: URL[] = [];
    const sent: BudgetQuotaSampleWire[][] = [];
    const logs: Record<string, unknown>[] = [];
    let i = 0;
    const make = () =>
      new QuotaSync({
        baseUrl: "http://proxy.internal:8317",
        managementKey: "mgmt",
        statePath: join(dir, "quota-sync.json"),
        send: (msg) => {
          if (opts.deliver === false) return false;
          sent.push(msg.samples);
          return true;
        },
        isConnected: () => true,
        accounts: () => accounts,
        now: () => new Date("2026-12-20T12:00:00Z"),
        pageLimit: 2,
        log: (line) => logs.push(line),
        fetch: async (target) => {
          const url = new URL(String(target));
          urls.push(url);
          const page = typeof pages === "function" ? pages(url) : (pages[i++] ?? { body: { observations: [], next_cursor: null, unmapped: 0 } });
          return new Response(JSON.stringify(page.body ?? {}), { status: page.status ?? 200, headers: { "content-type": "application/json" } });
        },
      });
    return { make, urls, sent, logs };
  }

  it("imports the history since 2026-10-28 once, page by page, as poller samples keyed by auth_index", async () => {
    const h = harness([
      {
        body: {
          observations: [
            obs({}),
            obs({ auth_index: null, observed_at: "2026-10-28T00:06:00Z" }),
          ],
          next_cursor: "c2",
          unmapped: 1,
        },
      },
      {
        body: {
          observations: [
            obs({ provider: "codex", pool: "coding:18000", period_seconds: 18000, used_percent: 55, observed_at: "2026-10-28T00:10:00Z", auth_index: "fedcba9876543210" }),
            obs({ provider: "xai", pool: "credits", used_percent: null, observed_at: "2026-10-28T00:10:00Z" }),
          ],
          next_cursor: null,
          unmapped: 0,
        },
      },
    ]);
    const sync = h.make();
    expect(await sync.tick()).toBe(false);
    expect(h.urls.map((u) => [u.pathname, u.searchParams.get("since"), u.searchParams.get("cursor")])).toEqual([
      ["/v8/management/usage-insights/quotas", QUOTA_HISTORY_START, null],
      ["/v8/management/usage-insights/quotas", QUOTA_HISTORY_START, "c2"],
    ]);
    expect(h.sent).toEqual([
      [
        {
          accountId: "claude-a.json",
          authIndex: IDX,
          provider: "claude",
          window: "weekly",
          windowMinutes: 10_080,
          usedPercent: 10,
          resetsAt: "2026-11-03T00:00:00.000Z",
          observedAt: "2026-10-28T00:05:00.000Z",
        },
      ],
      // An account the runner does not report now is still kept, by its auth_index.
      [{ accountId: "fedcba9876543210", authIndex: "fedcba9876543210", provider: "codex", window: "5h", windowMinutes: 300, usedPercent: 55, resetsAt: "2026-11-03T00:00:00.000Z", observedAt: "2026-10-28T00:10:00.000Z" }],
    ]);
    expect(sync.status()).toMatchObject({ availability: "ok", since: "2026-10-28T00:10:00.000Z", unmapped: 1, empty: 1, importedAt: "2026-12-20T12:00:00.000Z" });
  });

  it("resumes from the persisted cursor after a restart instead of re-importing", async () => {
    let calls = 0;
    const h = harness((url) => {
      calls += 1;
      if (calls === 1) return { body: { observations: [obs({})], next_cursor: "c2", unmapped: 0 } };
      if (calls === 2) return { status: 500, body: { error: "boom" } };
      return url.searchParams.get("cursor") === "c2"
        ? { body: { observations: [obs({ observed_at: "2026-10-29T00:00:00Z" })], next_cursor: null, unmapped: 0 } }
        : { body: { observations: [], next_cursor: null, unmapped: 0 } };
    });
    await h.make().tick();
    const saved = JSON.parse(readFileSync(join(dir, "quota-sync.json"), "utf8"));
    expect(saved).toMatchObject({ since: QUOTA_HISTORY_START, cursor: "c2" });
    expect(JSON.stringify(saved)).not.toContain("mgmt");

    await h.make().tick();
    expect(h.urls.at(-1)!.searchParams.get("cursor")).toBe("c2");
    expect(JSON.parse(readFileSync(join(dir, "quota-sync.json"), "utf8"))).toMatchObject({ since: "2026-10-29T00:00:00.000Z" });
    expect(JSON.parse(readFileSync(join(dir, "quota-sync.json"), "utf8")).cursor).toBeUndefined();
  });

  it("keeps the cursor when the gateway did not take the samples", async () => {
    const h = harness([{ body: { observations: [obs({})], next_cursor: null, unmapped: 0 } }], { deliver: false });
    const sync = h.make();
    await sync.tick();
    expect(sync.status().since).toBe(QUOTA_HISTORY_START);
  });

  it("waits quietly while the fork's route is missing (404) or its worker is down (503)", async () => {
    const h = harness((url) => (url.pathname.endsWith("/quotas") ? { status: 404, body: "404 page not found" } : {}));
    const sync = h.make();
    await sync.tick();
    await sync.tick();
    await sync.tick();
    expect(h.sent).toEqual([]);
    expect(sync.status()).toMatchObject({ availability: "unavailable", since: QUOTA_HISTORY_START });
    // Logged once on the change, not on every tick.
    expect(h.logs).toEqual([{ step: "quota-sync", outcome: "unavailable", detail: "HTTP 404" }]);

    const down = harness([{ status: 503, body: { error: "usage insights unavailable" } }]);
    const second = down.make();
    expect(await second.tick()).toBe(false);
    expect(second.status().availability).toBe("unavailable");
  });

  it("restarts a pass from `since` when the proxy no longer accepts the cursor", async () => {
    let calls = 0;
    const h = harness((url) => {
      calls += 1;
      if (calls === 1) return { body: { observations: [obs({})], next_cursor: "stale", unmapped: 0 } };
      if (url.searchParams.get("cursor") === "stale") return { status: 400, body: { error: "bad cursor" } };
      return { body: { observations: [], next_cursor: null, unmapped: 0 } };
    });
    await h.make().tick();
    expect(h.urls.map((u) => u.searchParams.get("cursor"))).toEqual([null, "stale", null]);
  });

  it("does nothing without the management key or a connection", async () => {
    const urls: string[] = [];
    const sync = new QuotaSync({
      baseUrl: "http://proxy.internal:8317",
      statePath: join(dir, "x.json"),
      send: () => true,
      isConnected: () => true,
      accounts: () => accounts,
      fetch: async (target) => {
        urls.push(String(target));
        return new Response("{}");
      },
    });
    expect(await sync.tick()).toBe(false);
    expect(urls).toEqual([]);
  });
});
