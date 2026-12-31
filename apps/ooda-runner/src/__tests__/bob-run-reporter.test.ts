import { afterEach, describe, expect, it, vi } from "vitest";

import { BobRunReporter } from "../bob-run-reporter";

const CFG = {
  baseUrl: "https://bob.example",
  apiKey: "bob_live_test",
  workspaceId: "ws-1",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BobRunReporter", () => {
  it("attaches a metadata-only trace reference to its run", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}"));
    const reporter = new BobRunReporter(CFG);
    await reporter.pushTrace("run-1", {
      traceId: "1".repeat(32),
      spanId: "2".repeat(16),
      sampled: true,
    });
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    expect(body).toEqual({
      type: "test-report",
      storageKey: `trace:run-1:${"1".repeat(32)}:${"2".repeat(16)}`,
      metadata: {
        kind: "trace_reference",
        traceId: "1".repeat(32),
        spanId: "2".repeat(16),
        sampled: true,
        captureState: "pending",
      },
    });
  });
  it("is disabled and no-ops when config is missing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch" as any);
    const r = new BobRunReporter({});
    expect(r.enabled).toBe(false);
    expect(
      await r.startRun({ workItemId: "w", agentType: "claude" }),
    ).toBeNull();
    await r.pushLog("anything", "output");
    await r.finishRun("anything", "completed");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("opens a run (createRun + PATCH running) and returns the run id", async () => {
    const calls: Array<{ url: string; method: string; body: any }> = [];
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (
      url: string,
      init: any,
    ) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ id: "run-123" }), { status: 200 });
    }) as any);

    const r = new BobRunReporter(CFG);
    const runId = await r.startRun({
      workItemId: "BOB-1",
      agentType: "codex",
      title: "Fix bug",
    });

    expect(runId).toBe("run-123");
    expect(calls[0]).toMatchObject({
      url: "https://bob.example/api/v1/runs",
      method: "POST",
      body: { workItemId: "BOB-1", workspaceId: "ws-1", agentType: "codex" },
    });
    expect(calls[0]!.body.agentConfig.title).toBe("Fix bug");
    expect(calls[1]).toMatchObject({
      url: "https://bob.example/api/v1/runs/run-123",
      method: "PATCH",
      body: { status: "running" },
    });
  });

  it("pushes log output inline as a log artifact", async () => {
    const calls: any[] = [];
    vi.spyOn(globalThis, "fetch" as any).mockImplementation((async (
      url: string,
      init: any,
    ) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response("{}", { status: 200 });
    }) as any);

    const r = new BobRunReporter(CFG);
    await r.pushLog("run-9", "hello stdout");

    expect(calls[0].url).toBe(
      "https://bob.example/api/v1/runs/run-9/artifacts",
    );
    expect(calls[0].body).toMatchObject({ type: "log" });
    expect(calls[0].body.metadata.content).toBe("hello stdout");
  });

  it("uploads a log only when it changed since the last accepted upload (BOB-244)", async () => {
    const uploads: string[] = [];
    let accept = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.type === "log") uploads.push(body.metadata.content);
      return new Response("{}", { status: accept ? 200 : 503 });
    });

    const r = new BobRunReporter(CFG);
    await r.pushLog("run-9", "one");
    accept = true;
    await r.pushLog("run-9", "one"); // the first upload was refused, so it is sent again
    await r.pushLog("run-9", "one");
    await r.pushLog("run-9", "one two");
    await r.pushLog("run-9", "one two");
    await r.pushLog("run-10", "one two"); // another run has its own log
    expect(uploads).toEqual(["one", "one", "one two", "one two"]);
  });

  it("sends a run's logs in order, so a slow upload cannot replace a newer log", async () => {
    const started: string[] = [];
    let release = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { content } = JSON.parse(String(init?.body)).metadata;
      started.push(content);
      if (content === "slow") await new Promise<void>((resolve) => { release = resolve; });
      return new Response("{}", { status: 200 });
    });

    const r = new BobRunReporter(CFG);
    const slow = r.pushLog("run-9", "slow");
    await vi.waitFor(() => expect(started).toEqual(["slow"]));
    const skipped = r.pushLog("run-9", "older"); // a newer log is ready before its turn
    const final = r.pushLog("run-9", "final");
    await r.pushLog("run-10", "other run"); // does not wait for run-9
    expect(started).toEqual(["slow", "other run"]);
    release();
    await Promise.all([slow, skipped, final]);
    expect(started).toEqual(["slow", "other run", "final"]);
  });

  it("never throws when the network fails", async () => {
    vi.spyOn(globalThis, "fetch" as any).mockRejectedValue(
      new Error("ECONNREFUSED"),
    );
    const r = new BobRunReporter(CFG);
    await expect(
      r.startRun({ workItemId: "w", agentType: "x" }),
    ).resolves.toBeNull();
    await expect(r.pushLog("run-1", "x")).resolves.toBeUndefined();
    await expect(r.finishRun("run-1", "failed")).resolves.toBeUndefined();
  });

  it("does not call finish when there is no run id", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch" as any);
    const r = new BobRunReporter(CFG);
    await r.finishRun(null, "completed");
    await r.pushLog(null, "x");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
