import { describe, expect, it } from "vitest";
import { emptyView, reduce } from "@bob/sdlc-view";
import type { EdgeView, TrackedIssue } from "@bob/sdlc-view";

import { sdlcBeats } from "../src/sdlc-beats";
import { controlRoomFeed } from "../src/control-room";
import { createBeatLog } from "../src/beat-log";
import { beatLine } from "../src/effects";
import { delta, snapshot, viewOf } from "./fixtures";

const base = viewOf(snapshot([{ itemId: "1", state: "running" }, { itemId: "2", state: "validating" }, { itemId: "3", state: "review" }]));
const kinds = (prev = base, ...msgs: Parameters<typeof reduce>[1][]) => {
  const next = msgs.reduce(reduce, prev);
  return sdlcBeats(prev, next, 1000).map((b) => `${b.subject.itemId ?? "-"}:${b.kind}${b.data?.milestone ? `:${b.data.milestone}` : ""}`);
};

function trackedChecks(id: string, checks: NonNullable<TrackedIssue["pr"]>["checks"], version: number): TrackedIssue {
  return {
    id,
    key: "BOB-123",
    title: "Tracked work",
    url: null,
    state: { name: "In progress", type: "started" },
    project: { id: "p", name: "Bob" },
    team: null,
    updatedAt: 1,
    dispatchable: false,
    version,
    pr: { repo: "gmackie/bob", number: 123, url: "https://git.forgegraf.com/gmackie/bob/pulls/123", state: "open", headSha: "a".repeat(40), checks, checkedAt: version },
  };
}

const updateChecks = (view: EdgeView, seq: number, ...issues: TrackedIssue[]) =>
  reduce(view, { type: "delta", seq, plans: [], items: [], coordinatorSeenAt: seq, issues });

describe("sdlcBeats", () => {
  it("treats the first snapshot and a new epoch as a baseline, not as events", () => {
    expect(sdlcBeats(emptyView(), base, 0)).toEqual([]);
    const reset = reduce(base, snapshot([{ itemId: "1", state: "completed" }], "e2", 1));
    expect(sdlcBeats(base, reset, 0)).toEqual([]);
  });

  it("classifies forward moves, loops, failures and needs-human", () => {
    expect(
      kinds(
        base,
        delta(2, [
          { itemId: "1", state: "waiting-input", rv: 2 },
          { itemId: "2", state: "failed", rv: 2 },
          { itemId: "3", state: "validating", rv: 2 },
        ]),
      ),
    ).toEqual(["1:item.needs_human", "2:item.failed", "3:item.looped"]);
    expect(kinds(base, delta(2, [{ itemId: "1", state: "validating", rv: 2 }]))).toEqual(["1:item.advanced"]);
  });

  it("emits release stages, a CI miss and new milestones once", () => {
    const prev = reduce(base, delta(2, [{ itemId: "2", state: "validating", rv: 2, release: { stage: "checks-running" } }]));
    expect(
      kinds(prev, delta(3, [{ itemId: "2", state: "validating", rv: 3, release: { stage: "checks-failed" }, milestones: ["execution-succeeded"] }])),
    ).toEqual(["2:item.failed", "2:release.stage", "2:milestone:execution-succeeded"]);
  });

  it("emits item.left when a plan completes", () => {
    expect(kinds(base, delta(2, [], "completed", 2))).toEqual(["1:item.left", "2:item.left", "3:item.left"]);
  });

  it("emits one gap beat when the edge skips a seq", () => {
    const out = kinds(base, delta(5, [{ itemId: "1", state: "validating", rv: 2 }]));
    expect(out).toEqual(["-:gap", "1:item.advanced"]);
  });

  it("is deterministic and replay-safe", () => {
    const d = delta(2, [{ itemId: "3", state: "deploying", rv: 2 }, { itemId: "1", state: "validating", rv: 2 }]);
    const shuffled = { ...d, items: [...(d as { items: unknown[] }).items].reverse() } as typeof d;
    const a = sdlcBeats(base, reduce(base, d), 7);
    const b = sdlcBeats(base, reduce(base, shuffled), 7);
    expect(a).toEqual(b);
    expect(new Set(a.map((x) => x.id)).size).toBe(a.length);
    const once = reduce(base, d);
    expect(sdlcBeats(once, reduce(once, d), 8)).toEqual([]);
  });

  it("carries the tracker identifier and release refs", () => {
    const prev = reduce(base, delta(2, [{ itemId: "3", state: "review", rv: 2, release: { stage: "review-ready", pullRequest: { repository: { integrationId: "forgegraph", repositoryId: "bob" }, number: 305 } } }]));
    const next = reduce(prev, delta(3, [{ itemId: "3", state: "deploying", rv: 3, release: { stage: "deploying", deploymentId: "dep-9", mergeSha: "abc" }, milestones: ["merged"] }]));
    const beat = sdlcBeats(prev, next, 0).find((b) => b.kind === "milestone")!;
    expect(beat.subject).toMatchObject({ itemId: "3", issue: "BOB-3", deploymentId: "dep-9", sha: "abc" });
  });

  it("lights the CI rack when a tracked PR changes without a coordinator item", () => {
    const before = updateChecks(base, 2, trackedChecks("tracked", "pending", 1));
    const after = updateChecks(before, 3, trackedChecks("tracked", "failure", 2));
    const beats = sdlcBeats(before, after, 100);
    expect(beats).toEqual([expect.objectContaining({
      kind: "ci.checks",
      subject: expect.objectContaining({ itemId: "tracked", issue: "BOB-123", pr: 123 }),
      data: { from: "pending", to: "failure" },
    })]);
    const log = createBeatLog();
    log.push(beats, 100);
    expect(controlRoomFeed(log.recent(), 100, new Set(["tracked"])).ci?.id).toBe(beats[0]?.id);
    expect(controlRoomFeed(log.recent(), 100, new Set(["other"])).events).toEqual([]);
  });

  it("reports tracked issue moves without a PR and scopes them to their own floor", () => {
    const queued = {
      ...trackedChecks("tracked", null, 1),
      pr: null,
      state: { name: "Todo", type: "unstarted" } as const,
    };
    const before = updateChecks(base, 2, queued, { ...queued, id: "iss-1" });
    const started = { ...queued, state: { name: "In progress", type: "started" } as const, version: 2 };
    const after = updateChecks(before, 3, started, { ...started, id: "iss-1" });
    const beats = sdlcBeats(before, after, 100);
    expect(beats).toHaveLength(1);
    expect(beats[0]).toMatchObject({
      kind: "issue.state",
      subject: { itemId: "tracked", issue: "BOB-123" },
    });
    expect(beats.map(beatLine)).toEqual(["BOB-123 · Todo → In progress"]);
    const log = createBeatLog();
    log.push(beats, 100);
    expect(controlRoomFeed(log.recent(), 100, new Set(["tracked"])).events).toHaveLength(1);
    expect(controlRoomFeed(log.recent(), 100, new Set(["other"])).events).toEqual([]);
  });

  it("ignores a refreshed timestamp, duplicate coordinator work, and a gap in tracked history", () => {
    const before = updateChecks(base, 2, trackedChecks("tracked", "pending", 1), trackedChecks("iss-1", "pending", 1));
    const after = updateChecks(before, 3, trackedChecks("tracked", "pending", 2), trackedChecks("iss-1", "success", 2));
    expect(sdlcBeats(before, after, 100)).toEqual([]);
    const gap = updateChecks(after, 5, trackedChecks("tracked", "success", 3));
    expect(sdlcBeats(after, gap, 100).map((beat) => beat.kind)).toEqual(["gap"]);
  });

  it("reports the tracked PR merge without a production milestone", () => {
    const tracked = trackedChecks("tracked", "success", 1);
    const before = updateChecks(base, 2, tracked);
    if (!tracked.pr) throw new Error("Expected a tracked PR");
    const after = updateChecks(before, 3, { ...tracked, pr: { ...tracked.pr, state: "merged", checks: null }, version: 2 });
    expect(sdlcBeats(before, after, 100)).toEqual([
      expect.objectContaining({ kind: "milestone", data: { milestone: "merged" } }),
    ]);
  });
});
