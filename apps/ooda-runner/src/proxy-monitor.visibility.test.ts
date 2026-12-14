import { beforeEach, describe, expect, it } from "vitest";

import { collectProxySnapshot, modelsByProvider, resetLatestVersionCache } from "./proxy-monitor";
import { ProxyControl, redactLogLine } from "./proxy-control";

const route = { baseUrl: "http://proxy.internal:8317", apiKey: "proxy-key" };
const now = new Date("2026-12-13T12:00:00.000Z");

function stub(input: { inFlight?: number | "missing"; latest?: string | "fail"; calls?: string[] }) {
  return async (target: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new Request(target, init).url;
    input.calls?.push(url);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
    if (url.endsWith("/v1/models")) {
      return json({
        data: [
          { id: "claude-opus-5-5", owned_by: "anthropic" },
          { id: "claude-sonnet-5-5", owned_by: "anthropic" },
          { id: "gpt-6.3-astra", owned_by: "openai" },
          { id: "grok-4.7", owned_by: "xai" },
          { id: "no-owner" },
        ],
      });
    }
    if (url.includes("/v8/management/credentials")) return json({ files: [] }, 200, { "X-CPA-VERSION": "v6.9.1", "X-CPA-COMMIT": "abc" });
    if (url.includes("/observability/requests/in-flight")) {
      if (input.inFlight === "missing") return new Response("404 page not found", { status: 404 });
      return json({ in_flight: input.inFlight ?? 3, by_provider: { claude: 2, codex: 1 }, oldest_started_at: "2026-12-13T11:59:00Z" });
    }
    if (url.includes("/server/latest-version")) {
      if (input.latest === "fail") return json({ error: "request_failed" }, 502);
      return json({ "latest-version": input.latest ?? "v6.10.0" });
    }
    return new Response("not found", { status: 404 });
  };
}

describe("proxy snapshot visibility", () => {
  beforeEach(() => resetLatestVersionCache());

  it("reports the proxy's version, newest release, in-flight counts and served models", async () => {
    const snapshot = await collectProxySnapshot({ route, managementKey: "mgmt", fetch: stub({}) }, now);
    expect(snapshot.version).toBe("v6.9.1");
    expect(snapshot.latestVersion).toBe("v6.10.0");
    expect(snapshot.inFlight).toEqual({ total: 3, byProvider: { claude: 2, codex: 1 }, oldestStartedAt: "2026-12-13T11:59:00.000Z" });
    expect(snapshot.models).toEqual({
      claude: ["claude-opus-5-5", "claude-sonnet-5-5"],
      codex: ["gpt-6.3-astra"],
      grok: ["grok-4.7"],
    });
  });

  it("asks for the latest release at most every few hours, even when it fails", async () => {
    const calls: string[] = [];
    await collectProxySnapshot({ route, managementKey: "mgmt", fetch: stub({ latest: "fail", calls }) }, now);
    await collectProxySnapshot({ route, managementKey: "mgmt", fetch: stub({ calls }) }, new Date(now.getTime() + 60_000));
    expect(calls.filter((u) => u.includes("latest-version"))).toHaveLength(1);
    const later = await collectProxySnapshot({ route, managementKey: "mgmt", fetch: stub({ calls }) }, new Date(now.getTime() + 7 * 3_600_000));
    expect(calls.filter((u) => u.includes("latest-version"))).toHaveLength(2);
    expect(later.latestVersion).toBe("v6.10.0");
  });

  it("leaves in-flight out quietly on a proxy without the route", async () => {
    const snapshot = await collectProxySnapshot({ route, managementKey: "mgmt", fetch: stub({ inFlight: "missing" }) }, now);
    expect(snapshot.inFlight).toBeUndefined();
    expect(snapshot.managementError).toBeUndefined();
  });

  it("asks nothing of the management API without the key, but still lists models", async () => {
    const calls: string[] = [];
    const snapshot = await collectProxySnapshot({ route, fetch: stub({ calls }) }, now);
    expect(calls.some((u) => u.includes("/v8/management"))).toBe(false);
    expect(snapshot.models?.claude).toHaveLength(2);
  });

  it("ignores a models body that is not a list", () => {
    expect(modelsByProvider({ data: "nope" })).toBeUndefined();
    expect(modelsByProvider(null)).toBeUndefined();
  });
});

describe("proxy logs", () => {
  function control(reply: (url: string) => Response, { noKey = false }: { noKey?: boolean } = {}) {
    const managementKey = noKey ? undefined : "mgmt";
    const sent: Record<string, unknown>[] = [];
    const calls: string[] = [];
    const c = new ProxyControl({
      route,
      managementKey,
      send: (m) => sent.push(m),
      accounts: () => [],
      refreshSnapshot: async () => {},
      fetch: async (target, init) => {
        const url = new Request(target, init).url;
        calls.push(url);
        return reply(url);
      },
    });
    return { c, sent, calls };
  }
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("returns redacted lines, the cursor and the error-log count", async () => {
    const h = control((url) =>
      url.includes("/logs/errors")
        ? json({ files: [{ name: "a.log" }, { name: "b.log" }] })
        : json({
            lines: [
              "[2026-12-13 12:00:01] [info] 200 | 1.2s | 203.0.113.7 | POST /v1/messages",
              "[2026-12-13 12:00:02] [warn] refresh failed for someone@example.com: Bearer abcdefghijklmnopqrstuvwxyz",
            ],
            "latest-timestamp": 1765627202,
          }),
    );
    await h.c.logs("r1", { limit: 50, after: 1765627100 });
    expect(h.calls[0]).toBe("http://proxy.internal:8317/v8/management/observability/logs?limit=50&after=1765627100");
    const result = h.sent[0] as { ok: boolean; logs: { lines: string[]; latest: number; errorLogCount: number } };
    expect(result.ok).toBe(true);
    expect(result.logs.latest).toBe(1765627202);
    expect(result.logs.errorLogCount).toBe(2);
    const text = result.logs.lines.join("\n");
    expect(text).not.toContain("203.0.113.7");
    expect(text).not.toContain("someone@example.com");
    expect(text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(text).toContain("12:00:01");
  });

  it("caps the number of lines", async () => {
    const h = control((url) => (url.includes("/logs/errors") ? json({ files: [] }) : json({ lines: [] })));
    await h.c.logs("r2", { limit: 10_000 });
    expect(h.calls[0]).toContain("limit=300");
  });

  it("says when the proxy is not logging to file", async () => {
    const h = control((url) => (url.includes("/logs/errors") ? json({ files: [] }) : json({ error: "logging to file disabled" }, 400)));
    await h.c.logs("r3", {});
    expect(h.sent[0]).toMatchObject({ type: "proxy_logs_result", ok: false, detail: expect.stringMatching(/logging to file disabled/) });
  });

  it("refuses without a management key", async () => {
    const h = control(() => json({}), { noKey: true });
    await h.c.logs("r4", {});
    expect(h.calls).toEqual([]);
    expect(h.sent[0]).toMatchObject({ ok: false });
  });

  it("keeps clock times while masking addresses", () => {
    expect(redactLogLine("12:34:56 from 10.0.0.1 and fe80:0:0:0:1:2:3:4")).toBe("12:34:56 from [ip] and [ip]");
  });
});
