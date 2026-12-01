import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@gmacko/core/telemetry/deep", () => ({
  tracedFetch: (url: string, init: RequestInit) => fetch(url, init),
  getTraceReference: () => null,
  validateTraceCarrier: () => false,
}));

import { BobRunReporter } from "./bob-run-reporter";

afterEach(() => vi.unstubAllGlobals());

describe("BobRunReporter.pushLinks", () => {
  it("records each link as a link artifact on the run", async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(init.body as string) });
        return Response.json({});
      }),
    );
    const reporter = new BobRunReporter({
      baseUrl: "https://bob.example/",
      apiKey: "bob_live_test",
      workspaceId: "w",
    });
    await reporter.pushLinks("run-1", [
      { label: "LevelForge turn 16", url: "https://levelforge.io/t/16" },
    ]);
    expect(calls).toEqual([
      {
        url: "https://bob.example/api/v1/runs/run-1/artifacts",
        body: {
          type: "file-snapshot",
          storageKey: "link:run-1:0",
          metadata: {
            kind: "link",
            label: "LevelForge turn 16",
            url: "https://levelforge.io/t/16",
          },
        },
      },
    ]);
  });

  it("does nothing without a run", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await new BobRunReporter({
      baseUrl: "https://bob.example",
      apiKey: "k",
      workspaceId: "w",
    }).pushLinks(null, [{ label: "x", url: "https://x.example" }]);
    expect(request).not.toHaveBeenCalled();
  });
});
