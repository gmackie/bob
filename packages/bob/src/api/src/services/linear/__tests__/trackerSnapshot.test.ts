import { describe, expect, it, vi } from "vitest";

import { readTrackerIssues, readTrackerProjects } from "../trackerSnapshot";

const page = (field: string, ids: string[], endCursor: string | null) => ({
  data: {
    [field]: {
      nodes: ids.map((id) => ({ id })),
      pageInfo: { hasNextPage: endCursor !== null, endCursor },
    },
  },
});
const sleep = () => Promise.resolve();

describe("tracker snapshot", () => {
  it("follows every page", async () => {
    const rawRequest = vi
      .fn()
      .mockResolvedValueOnce(page("projects", ["a"], "c1"))
      .mockResolvedValueOnce(page("projects", ["b"], null));
    const projects = await readTrackerProjects({ rawRequest });
    expect(projects.map((p) => p.id)).toEqual(["a", "b"]);
    expect(rawRequest.mock.calls.map((c) => c[1].after)).toEqual([null, "c1"]);
  });

  it("retries a server error such as Cloudflare 1101", async () => {
    const rawRequest = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("error code: 1101"), { status: 500 }))
      .mockResolvedValueOnce(page("issues", ["a"], null));
    expect(await readTrackerIssues({ rawRequest }, { sleep })).toHaveLength(1);
  });

  it("gives up after three server errors, and at once on an auth error", async () => {
    const down = vi.fn().mockRejectedValue(Object.assign(new Error("1101"), { status: 500 }));
    await expect(readTrackerIssues({ rawRequest: down }, { sleep })).rejects.toThrow("1101");
    expect(down).toHaveBeenCalledTimes(3);

    const denied = vi.fn().mockRejectedValue(Object.assign(new Error("denied"), { status: 401 }));
    await expect(readTrackerIssues({ rawRequest: denied }, { sleep })).rejects.toThrow("denied");
    expect(denied).toHaveBeenCalledTimes(1);
  });

  it("times out a request that never answers", async () => {
    const rawRequest = vi.fn(() => new Promise<{ data?: unknown }>(() => undefined));
    await expect(readTrackerIssues({ rawRequest }, { sleep, timeoutMs: 5 })).rejects.toThrow(
      "did not answer",
    );
  });

  it("refuses a cursor that does not advance", async () => {
    const rawRequest = vi.fn().mockResolvedValue(page("issues", ["a"], "same"));
    await expect(readTrackerIssues({ rawRequest })).rejects.toThrow("did not advance");
  });
});
