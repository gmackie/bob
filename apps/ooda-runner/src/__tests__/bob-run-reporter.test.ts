import { afterEach, describe, expect, it, vi } from "vitest";

import { BobRunReporter } from "../bob-run-reporter";

const CFG = {
  baseUrl: "https://bob.example",
  apiKey: "bob_live_test",
  workspaceId: "ws-1",
  retryDelaysMs: [],
};

afterEach(() => {
  vi.useRealTimers();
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

  it("stops streaming a closed run's log, however much its agent prints, and still sends the last one", async () => {
    vi.useFakeTimers();
    const uploads: { content: string; sequence: number }[] = [];
    let runClosed = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.type === "log") uploads.push(body.metadata);
      return Response.json({ runClosed });
    });

    const r = new BobRunReporter(CFG);
    let output = "";
    const stop = r.streamLog("run-9", () => (output += "more "));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(uploads).toHaveLength(2);
    runClosed = true;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(uploads).toHaveLength(3); // the one that learned it was closed
    await r.pushLog("run-9", "last");
    stop();
    await r.finishRun("run-9", "completed");

    expect(uploads.map(({ content }) => content)).toEqual(["more ", "more more ", "more more more ", "last"]);
    const sequences = uploads.map(({ sequence }) => sequence);
    expect(sequences).toEqual([...new Set(sequences)].sort((a, b) => a - b));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not pile up uploads while Bob is slow, so the last log goes out next", async () => {
    vi.useFakeTimers();
    const uploads: string[] = [];
    let fail = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      uploads.push(JSON.parse(String(init?.body)).metadata.content);
      // Bob accepts nothing until the last log, so each waiting upload would be sent.
      if (uploads.at(-1) === "last" && uploads.length > 2) return Response.json({});
      await new Promise<void>((resolve) => { fail = resolve; });
      return new Response("{}", { status: 503 });
    });

    const r = new BobRunReporter(CFG);
    let output = "";
    const stop = r.streamLog("run-9", () => (output += "more "));
    await vi.advanceTimersByTimeAsync(600_000);
    stop();
    expect(output).toBe("more "); // later ticks did not even read the output
    const last = r.pushLog("run-9", "last");
    fail();
    await vi.advanceTimersByTimeAsync(0);
    fail();
    await last;
    expect(uploads).toEqual(["more ", "last"]);
  });

  it("retries the last log after a network error, but never a timed upload", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      calls += 1;
      throw new Error("ECONNREFUSED");
    });
    const r = new BobRunReporter({ ...CFG, retryDelaysMs: [1, 1] });

    const stop = r.streamLog("run-9", () => "partial");
    await vi.advanceTimersByTimeAsync(10_000);
    stop();
    expect(calls).toBe(1);
    const last = r.pushLog("run-9", "last");
    await vi.advanceTimersByTimeAsync(10);
    await last;
    expect(calls).toBe(4);
  });

  it("retries the last log when Bob is failing, but not when Bob refuses it", async () => {
    const statuses: number[] = [];
    let answers = [503, 200];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const status = answers.shift() ?? 500;
      statuses.push(status);
      return new Response("{}", { status });
    });
    const r = new BobRunReporter({ ...CFG, retryDelaysMs: [1, 1] });

    await r.pushLog("run-9", "last");
    expect(statuses).toEqual([503, 200]);
    answers = [404];
    await r.pushLog("run-10", "last");
    expect(statuses).toEqual([503, 200, 404]);
    answers = [];
    await r.pushLog("run-11", "last"); // gives up after the two retries
    expect(statuses).toEqual([503, 200, 404, 500, 500, 500]);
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
