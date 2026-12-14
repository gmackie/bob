// BOB-80 (BOB-75 Phase 3): the edge's attempt level — tail route, tail validation and
// fan-out, watches across hibernation, the unavailable marker, ResolveInput checks.
import { describe, expect, it, vi } from "vitest";
import { encodeAnswers, MAX_WATCHED_ITEMS, TAIL_LIMITS, type CiMessage, type ItemSnapshot, type PendingInput, type PlanSnapshot, type TailFrame } from "@bob/sdlc-view";
import { normalizeEvents } from "@bob/events/ingest";
import { PipelineSource } from "./pipeline";
import { AttemptEdge, tailResponse } from "./attempt-edge";
import { EdgeController } from "./controller";
import { attachUser, greet, greetedSockets, handleCommand, parseCommandMessage, parseWatchMessage, readAttachment } from "./edge-sockets";
import { handleSdlcRoute, type SdlcRouteEnv } from "./routes";
import type { IngestBatch } from "./store";
import { MAX_TAIL_ITEMS, MAX_TAIL_BYTES, parseTailFrame, parseTailPost, TAIL_STALE_MS, TailHub } from "./tail";
import { nodeSqlitePort } from "./test-helpers/node-sqlite";

function fakeSocket() {
  let attachment: unknown = null;
  const socket = {
    sent: [] as string[],
    send(data: string) { socket.sent.push(data); },
    serializeAttachment(value: unknown) { attachment = structuredClone(value); },
    deserializeAttachment() { return attachment; },
  };
  return socket;
}
type Socket = ReturnType<typeof fakeSocket>;
const rehydrate = (s: Socket) => { const copy = fakeSocket(); copy.serializeAttachment(s.deserializeAttachment()); return copy; };
const messages = (s: Socket) => s.sent.map((d) => JSON.parse(d) as Record<string, unknown>);

const target = { environmentId: "e", projectId: "bob", repository: { integrationId: "forgegraph", repositoryId: "bob" } };
const plan: PlanSnapshot = {
  planId: "p1", resourceVersion: 1, state: "active",
  definition: { items: [{ itemId: "i1", issue: { integrationId: "k", workspaceId: "w", teamId: "t", projectId: "p", issueId: "x" }, target, completionTarget: "execution" }], dependencies: [], concurrencyLimit: 1 },
};
const pending: PendingInput = {
  attemptId: "a1", promptId: "r1", kind: "user_input", createdAt: "2026-11-15T00:00:00Z",
  questions: [
    { id: "q1", question: "Which?", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
    { id: "q2", question: "Any notes?", options: [], multiSelect: false },
  ],
};
const item = (state: ItemSnapshot["state"], extra: Partial<ItemSnapshot> = {}, itemId = "i1"): ItemSnapshot => ({
  itemId, planId: "p1", resourceVersion: 5, state, currentAttemptId: "a1",
  execution: { attemptId: "a1", target, thread: { environmentId: "e", projectId: "bob", threadId: "t1" } },
  achievedMilestones: [], operationIds: [], evidenceRefs: [], ...extra,
});
const frame = (itemId = "i1", lines = ["hello"], extra: Partial<TailFrame> = {}): TailFrame =>
  ({ itemId, attemptId: "a1", threadId: "t1", lines, threadStatus: "running", at: "2026-11-15T00:00:00Z", ...extra });

const VIEWERS = "u1, u2";
function harness(items: ItemSnapshot[] = [item("running")], pipeline?: PipelineSource) {
  let clock = 1_000_000;
  const all: Socket[] = [];
  const sql = nodeSqlitePort();
  const controller = new EdgeController({ sql, sockets: () => greetedSockets(all), now: () => clock, newEpoch: () => "e1" });
  const ingest = (b: Partial<IngestBatch> = {}) => controller.ingest({ contractVersion: "1", kind: "heartbeat", watermark: 0, plans: [], items: [], ...b });
  ingest({ kind: "snapshot", watermark: 1, plans: [plan], items });
  const ciMessage = vi.fn(async (i: ItemSnapshot): Promise<CiMessage> => ({ type: "ci", itemId: i.itemId, available: false, reason: "no commit yet", at: "t" }));
  const work: Promise<unknown>[] = [];
  let viewers = VIEWERS;
  const edge = new AttemptEdge({
    sockets: () => all,
    item: (id) => controller.store.item(id),
    plan: (id) => controller.store.plan(id),
    topology: () => controller.store.meta().topology,
    ci: { message: ciMessage },
    pipeline,
    viewerIds: () => viewers,
    now: () => clock,
    schedule: (w) => { work.push(w); },
  });
  const connect = (userId: string | null, greeted = true) => {
    const s = fakeSocket();
    attachUser(s, userId);
    all.push(s);
    if (greeted) greet(controller, s, { cursor: null, epoch: null }, () => {});
    s.sent.length = 0;
    return s;
  };
  const watch = (s: Socket, itemId: string | null) => edge.watch(s, parseWatchMessage(JSON.stringify({ type: "watch", itemId }))!);
  return {
    all, controller, edge, connect, watch, ingest, ciMessage, sql,
    settle: () => Promise.all(work.splice(0)),
    setViewers: (v: string) => { viewers = v; },
    tick: (ms: number) => { clock += ms; },
  };
}

// ─── Route ────────────────────────────────────────────────────────────────────

const TOKEN = "k".repeat(40);
function namespace() {
  const calls: Array<{ path: string; body: string }> = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        calls.push({ path: new URL(request.url).pathname, body: await request.text() });
        return Response.json({ accepted: 1 });
      },
    }),
  };
}
const routeEnv = () => ({ SDLC_EDGE: namespace(), SDLC_EDGE_WORKSPACE_ID: "w", SDLC_EDGE_INGEST_TOKEN: TOKEN, SDLC_VIEWER_USER_IDS: "u1" });
const postTail = (env: ReturnType<typeof routeEnv>, body: BodyInit, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
  handleSdlcRoute(new Request("https://bob.test/api/sdlc/tail", { method: "POST", body, headers, duplex: "half" } as RequestInit), env as unknown as SdlcRouteEnv, async () => null);

describe("POST /api/sdlc/tail", () => {
  it("is 401 without the bearer or with the wrong one, and nothing reaches the DO", async () => {
    const env = routeEnv();
    const body = JSON.stringify({ frames: [frame()] });
    expect((await postTail(env, body, {})).status).toBe(401);
    expect((await postTail(env, body, { authorization: `Bearer ${"x".repeat(40)}` })).status).toBe(401);
    expect((await postTail(env, body, { authorization: TOKEN })).status).toBe(401);
    expect(env.SDLC_EDGE.calls).toEqual([]);
  });
  it("is 405 for anything but POST, after auth", async () => {
    const env = routeEnv();
    const res = await handleSdlcRoute(new Request("https://bob.test/api/sdlc/tail", { headers: { authorization: `Bearer ${TOKEN}` } }), env as unknown as SdlcRouteEnv, async () => null);
    expect(res.status).toBe(405);
  });
  it("is 413 over MAX_TAIL_BYTES, counted from the stream, not Content-Length", async () => {
    const env = routeEnv();
    const big = "x".repeat(MAX_TAIL_BYTES + 1);
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const res = await postTail(env, stream, { authorization: `Bearer ${TOKEN}`, "content-length": "10" });
    expect(res.status).toBe(413);
    expect(env.SDLC_EDGE.calls).toEqual([]);
  });
  it("forwards an authorized body to the DO's /tail", async () => {
    const env = routeEnv();
    const body = JSON.stringify({ frames: [frame()] });
    expect((await postTail(env, body)).status).toBe(200);
    expect(env.SDLC_EDGE.calls).toEqual([{ path: "/tail", body }]);
  });
  it("answers 503 when the edge is not configured", async () => {
    const res = await postTail({ ...routeEnv(), SDLC_EDGE_WORKSPACE_ID: "" }, "{}");
    expect(res.status).toBe(503);
  });
});

// ─── Validation ───────────────────────────────────────────────────────────────

describe("tail validation and clamping", () => {
  it("keeps the last maxLines lines, each cut to maxLineChars", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `${i}:${"y".repeat(500)}`);
    const parsed = parseTailFrame(frame("i1", lines))!;
    expect(parsed.lines).toHaveLength(TAIL_LIMITS.maxLines);
    expect(parsed.lines[0]!.startsWith("60:")).toBe(true);
    expect(parsed.lines.every((l) => l.length <= TAIL_LIMITS.maxLineChars)).toBe(true);
  });
  it("drops unknown fields", () => {
    expect(parseTailFrame({ ...frame(), secret: "x" })).toEqual(frame());
  });
  it("strips escape sequences and control characters from lines and threadStatus", () => {
    const esc = "\u001b";
    const parsed = parseTailFrame({ ...frame("i1", [`a${esc}]0;title${esc}\\b${esc}[2Jc\u0007\td`, `${esc}]8;;https://evil.test\u0007x`]), threadStatus: `run${esc}[31m` })!;
    expect(parsed.lines).toEqual(["abc  d", "x"]);
    expect(parsed.threadStatus).toBe("run");
  });
  it("refuses malformed frames and bodies", () => {
    for (const bad of [null, [], { ...frame(), itemId: "" }, { ...frame(), lines: "x" }, { ...frame(), lines: [1] }, { ...frame(), threadStatus: 3 }, { ...frame(), attemptId: "a".repeat(201) }]) {
      expect(parseTailFrame(bad)).toBeNull();
    }
    expect(parseTailPost({})).toBeNull();
    expect(parseTailPost({ frames: [frame(), { nope: true }] })).toBeNull();
    expect(parseTailPost([frame()])).toBeNull();
  });
  it("keeps at most maxFramesPerPost frames (the last ones) and the last frame per item", () => {
    const many = Array.from({ length: 70 }, (_, i) => frame(`i${i}`));
    const parsed = parseTailPost({ frames: many })!;
    expect(parsed).toHaveLength(TAIL_LIMITS.maxFramesPerPost);
    expect(parsed[0]!.itemId).toBe("i20");
    expect(parseTailPost({ frames: [frame("i1", ["old"]), frame("i2"), frame("i1", ["new"])] })!.map((f) => [f.itemId, f.lines[0]]))
      .toEqual([["i2", "hello"], ["i1", "new"]]);
  });
  it("tailResponse is 400 on bad JSON or shape, else the count relayed", async () => {
    const h = harness();
    expect(tailResponse(h.edge, "{").status).toBe(400);
    expect(tailResponse(h.edge, JSON.stringify({ frames: [{}] })).status).toBe(400);
    const ok = tailResponse(h.edge, JSON.stringify({ frames: [frame(), frame("i2")] }));
    expect(await ok.json()).toEqual({ accepted: 2 });
  });
  it("TailHub holds a bounded number of items, evicting the least recently updated", () => {
    const hub = new TailHub(3);
    for (const id of ["a", "b", "c"]) hub.put(frame(id), 0);
    hub.put(frame("a", ["again"]), 1);
    hub.put(frame("d"), 2);
    expect(hub.size).toBe(3);
    expect(hub.get("b")).toBeUndefined();
    expect(hub.get("a")!.frame.lines).toEqual(["again"]);
    expect(MAX_TAIL_ITEMS).toBeGreaterThan(0);
  });
});

// ─── Watch + fan-out ──────────────────────────────────────────────────────────

describe("watch and tail fan-out", () => {
  it("parses watch messages strictly", () => {
    expect(parseWatchMessage('{"type":"watch","itemId":"i1"}')).toEqual({ type: "watch", itemId: "i1" });
    expect(parseWatchMessage('{"type":"watch","itemId":null}')).toEqual({ type: "watch", itemId: null });
    for (const bad of ['{"type":"watch"}', '{"type":"watch","itemId":""}', '{"type":"watch","itemId":3}', '{"type":"hello"}', "nope", JSON.stringify({ type: "watch", itemId: "x".repeat(600) })]) {
      expect(parseWatchMessage(bad)).toBeNull();
    }
    expect(parseWatchMessage(new ArrayBuffer(4))).toBeNull();
  });
  it("sends a frame only to sockets watching that item", () => {
    const h = harness([item("running"), item("running", {}, "i2")]);
    const w1 = h.connect("u1"), w2 = h.connect("u2"), other = h.connect("u1"), idle = h.connect("u2");
    h.watch(w1, "i1"); h.watch(w2, "i1"); h.watch(other, "i2");
    for (const s of [w1, w2, other, idle]) s.sent.length = 0;
    h.edge.ingestTail([frame("i1", ["a"])]);
    expect(messages(w1)).toEqual([{ type: "tail", frame: frame("i1", ["a"]) }]);
    expect(messages(w2)).toEqual([{ type: "tail", frame: frame("i1", ["a"]) }]);
    expect(other.sent).toEqual([]);
    expect(idle.sent).toEqual([]);
  });
  it("refuses a watch from an ungreeted socket, a socket with no user, or a user off the allow-list", () => {
    const h = harness();
    const ungreeted = h.connect("u1", false), anon = h.connect(null), stranger = h.connect("u9");
    for (const s of [ungreeted, anon, stranger]) expect(h.watch(s, "i1")).toBe(false);
    h.edge.ingestTail([frame()]);
    for (const s of [ungreeted, anon, stranger]) expect(s.sent).toEqual([]);
    expect(readAttachment(stranger).watches).toBeUndefined();
  });
  it("re-checks the allow-list on fan-out", () => {
    const h = harness();
    const s = h.connect("u2");
    h.watch(s, "i1"); s.sent.length = 0;
    h.setViewers("u1");
    h.edge.ingestTail([frame()]);
    expect(s.sent).toEqual([]);
  });
  it("one watched item per socket: a new watch replaces it, null stops it", () => {
    const h = harness([item("running"), item("running", {}, "i2")]);
    const s = h.connect("u1");
    h.watch(s, "i1"); h.watch(s, "i2"); s.sent.length = 0;
    h.edge.ingestTail([frame("i1"), frame("i2")]);
    expect(messages(s).map((m) => (m.frame as TailFrame).itemId)).toEqual(["i2"]);
    h.watch(s, null); s.sent.length = 0;
    h.edge.ingestTail([frame("i2")]);
    expect(s.sent).toEqual([]);
    expect(readAttachment(s)).toEqual({ userId: "u1", greeted: true });
  });
  it("replays the latest frame to a new watcher, and nothing reaches storage", () => {
    const h = harness();
    const before = h.sql.statements.length;
    h.edge.ingestTail([frame("i1", ["one"])]);
    h.edge.ingestTail([frame("i1", ["two"])]);
    expect(h.sql.statements.length).toBe(before);
    const s = h.connect("u1");
    h.watch(s, "i1");
    expect(messages(s)[0]).toEqual({ type: "tail", frame: frame("i1", ["two"]) });
    expect(h.sql.statements.slice(before).some((q) => /INSERT|UPDATE|DELETE/i.test(q))).toBe(false);
  });
  it("the watch survives a hibernation round-trip of the attachment", () => {
    const h = harness();
    const s = h.connect("u1");
    h.watch(s, "i1");
    const woken = rehydrate(s);
    h.all.splice(h.all.indexOf(s), 1, woken);
    expect(readAttachment(woken)).toMatchObject({ greeted: true, userId: "u1", watches: ["i1"] });
    h.edge.ingestTail([frame()]);
    expect(messages(woken)).toEqual([{ type: "tail", frame: frame() }]);
    // A later hello keeps the watch.
    greet(h.controller, woken, { cursor: null, epoch: null }, () => {});
    expect(readAttachment(woken).watches).toEqual(["i1"]);
  });
});

// ─── Multi-watch (BOB-94) ─────────────────────────────────────────────────────

describe("multi-watch (BOB-94)", () => {
  const watchMany = (h: ReturnType<typeof harness>, s: Socket, itemIds: string[]) =>
    h.edge.watch(s, parseWatchMessage(JSON.stringify({ type: "watch", itemIds }))!);
  const running = (...ids: string[]) => ids.map((id) => item("running", {}, id));

  it("parses the multi form strictly", () => {
    expect(parseWatchMessage(JSON.stringify({ type: "watch", itemIds: ["i1", "i2"] }))).toEqual({ type: "watch", itemIds: ["i1", "i2"] });
    expect(parseWatchMessage(JSON.stringify({ type: "watch", itemIds: [] }))).toEqual({ type: "watch", itemIds: [] });
    for (const bad of [
      { type: "watch", itemIds: "i1" },
      { type: "watch", itemIds: ["i1", ""] },
      { type: "watch", itemIds: ["i1", 3] },
      { type: "watch", itemIds: ["x".repeat(201)] },
      { type: "watch", itemIds: ["i1"], itemId: "i2" },
      { type: "watch", itemIds: Array.from({ length: 4 * MAX_WATCHED_ITEMS + 1 }, (_, i) => `i${i}`) },
    ]) expect(parseWatchMessage(JSON.stringify(bad))).toBeNull();
    // Six ids of the longest allowed length fit under the message cap.
    const longest = Array.from({ length: MAX_WATCHED_ITEMS }, (_, i) => `${i}`.padEnd(200, "x"));
    expect(parseWatchMessage(JSON.stringify({ type: "watch", itemIds: longest }))).not.toBeNull();
  });

  it("sends each item's frames to every socket whose set contains it", () => {
    const h = harness(running("i1", "i2", "i3"));
    const desk = h.connect("u1"), single = h.connect("u2");
    watchMany(h, desk, ["i1", "i2"]); h.watch(single, "i2");
    for (const s of [desk, single]) s.sent.length = 0;
    h.edge.ingestTail([frame("i1"), frame("i2"), frame("i3")]);
    expect(messages(desk).map((m) => (m.frame as TailFrame).itemId)).toEqual(["i1", "i2"]);
    expect(messages(single).map((m) => (m.frame as TailFrame).itemId)).toEqual(["i2"]);
  });

  it("caps the set at MAX_WATCHED_ITEMS, deduped, in order", () => {
    const ids = Array.from({ length: MAX_WATCHED_ITEMS + 2 }, (_, i) => `i${i}`);
    const h = harness(running(...ids));
    const s = h.connect("u1");
    watchMany(h, s, [ids[1]!, ids[1]!, ...ids]);
    expect(readAttachment(s).watches).toEqual([ids[1], ids[0], ...ids.slice(2, MAX_WATCHED_ITEMS)]);
    s.sent.length = 0;
    h.edge.ingestTail(ids.map((id) => frame(id)));
    expect(messages(s)).toHaveLength(MAX_WATCHED_ITEMS);
    expect(h.edge.watchedItems()).toHaveLength(MAX_WATCHED_ITEMS);
  });

  it("a new set replaces the old one, replays only newly added items, and an empty list stops", async () => {
    const h = harness(running("i1", "i2", "i3"));
    h.edge.ingestTail([frame("i1"), frame("i2"), frame("i3")]);
    const s = h.connect("u1");
    expect(watchMany(h, s, ["i1", "i2"])).toBe(true);
    await h.settle();
    s.sent.length = 0;
    h.ciMessage.mockClear();
    watchMany(h, s, ["i2", "i3"]);
    await h.settle();
    expect(messages(s).map((m) => [m.type, (m.frame as TailFrame | undefined)?.itemId ?? m.itemId])).toEqual([["tail", "i3"], ["ci", "i3"]]);
    expect(h.ciMessage).toHaveBeenCalledTimes(1);
    s.sent.length = 0;
    h.edge.ingestTail([frame("i1"), frame("i2"), frame("i3")]);
    expect(messages(s).map((m) => (m.frame as TailFrame).itemId)).toEqual(["i2", "i3"]);
    expect(watchMany(h, s, [])).toBe(false);
    expect(readAttachment(s)).toEqual({ userId: "u1", greeted: true });
    s.sent.length = 0;
    h.edge.ingestTail([frame("i2")]);
    expect(s.sent).toEqual([]);
  });

  it("sends tailUnavailable per new item that has no fresh frame", () => {
    const h = harness(running("i1", "i2"));
    h.edge.ingestTail([frame("i1")]);
    const s = h.connect("u1");
    watchMany(h, s, ["i1", "i2"]);
    expect(messages(s).map((m) => m.type)).toEqual(["tail", "tailUnavailable"]);
    expect(messages(s)[1]).toMatchObject({ itemId: "i2" });
  });

  it("drops CI for an item that left the set before its reply arrived", async () => {
    const h = harness(running("i1", "i2"));
    const s = h.connect("u1");
    watchMany(h, s, ["i1", "i2"]);
    watchMany(h, s, ["i2"]);
    s.sent.length = 0;
    await h.settle();
    expect(messages(s).filter((m) => m.type === "ci").map((m) => m.itemId)).toEqual(["i2"]);
  });

  it("polls CI for every watched item once, however many sockets watch it", async () => {
    const h = harness(running("i1", "i2", "i3"));
    const a = h.connect("u1"), b = h.connect("u2");
    watchMany(h, a, ["i1", "i2"]); watchMany(h, b, ["i2", "i3"]);
    await h.settle();
    h.ciMessage.mockClear();
    expect(await h.edge.pollCi()).toBe(true);
    expect(h.ciMessage.mock.calls.map(([i]) => i.itemId).sort()).toEqual(["i1", "i2", "i3"]);
  });

  it("refuses a multi watch from a socket that may not watch", () => {
    const h = harness(running("i1", "i2"));
    const stranger = h.connect("u9");
    expect(watchMany(h, stranger, ["i1", "i2"])).toBe(false);
    expect(readAttachment(stranger).watches).toBeUndefined();
  });

  it("still serves a socket whose attachment holds the pre-BOB-94 single watch", () => {
    const h = harness(running("i1", "i2"));
    const s = h.connect("u1");
    s.serializeAttachment({ ...readAttachment(s), watch: "i1" });
    s.sent.length = 0;
    h.edge.ingestTail([frame("i1")]);
    expect(messages(s).map((m) => (m.frame as TailFrame).itemId)).toEqual(["i1"]);
    expect(h.edge.watchedItems()).toEqual(["i1"]);
    // The next watch rewrites it in the new form.
    watchMany(h, s, ["i2"]);
    expect(readAttachment(s)).toEqual({ userId: "u1", greeted: true, watches: ["i2"] });
  });

  it("a full set with a long user id stays under the 2 KiB hibernation attachment limit", () => {
    const h = harness();
    const s = h.connect("u".repeat(64));
    h.setViewers("u".repeat(64));
    watchMany(h, s, Array.from({ length: MAX_WATCHED_ITEMS }, (_, i) => `${i}`.padEnd(200, "x")));
    expect(new TextEncoder().encode(JSON.stringify(readAttachment(s))).byteLength).toBeLessThan(2048);
  });
});

describe("tailUnavailable on watch", () => {
  it("is sent for a running item with no frame yet", () => {
    const h = harness();
    const s = h.connect("u1");
    h.watch(s, "i1");
    expect(messages(s)).toEqual([{ type: "tailUnavailable", itemId: "i1", reason: expect.any(String) }]);
  });
  it("is sent for a waiting-input item whose last frame is older than TAIL_STALE_MS, after the stale frame", () => {
    const h = harness([item("waiting-input", { pendingInput: pending })]);
    h.edge.ingestTail([frame()]);
    h.tick(TAIL_STALE_MS + 1);
    const s = h.connect("u1");
    h.watch(s, "i1");
    expect(messages(s).map((m) => m.type)).toEqual(["tail", "tailUnavailable"]);
  });
  it("is not sent for a fresh frame, or for an item that is not running", () => {
    const h = harness([item("running"), item("completed", {}, "i2")]);
    h.edge.ingestTail([frame()]);
    h.tick(TAIL_STALE_MS - 1);
    const a = h.connect("u1"), b = h.connect("u1"), c = h.connect("u1");
    h.watch(a, "i1"); h.watch(b, "i2"); h.watch(c, "unknown");
    expect(messages(a).map((m) => m.type)).toEqual(["tail"]);
    expect(b.sent).toEqual([]);
    expect(c.sent).toEqual([]);
  });
});

describe("CI detail through the attempt edge", () => {
  it("sends CI to the watching socket after a watch, and polls only watched items", async () => {
    const h = harness([item("running"), item("running", {}, "i2")]);
    const s = h.connect("u1"), t = h.connect("u2");
    h.watch(s, "i1");
    await h.settle();
    expect(messages(s).filter((m) => m.type === "ci")).toEqual([{ type: "ci", itemId: "i1", available: false, reason: "no commit yet", at: "t" }]);
    s.sent.length = 0;
    expect(await h.edge.pollCi()).toBe(true);
    expect(h.ciMessage).toHaveBeenCalledTimes(2);
    expect(messages(s).map((m) => m.type)).toEqual(["ci"]);
    expect(t.sent).toEqual([]);
    h.watch(s, null);
    h.ciMessage.mockClear();
    expect(await h.edge.pollCi()).toBe(false);
    expect(h.ciMessage).not.toHaveBeenCalled();
  });
  it("drops a CI reply for a watch that moved on before it arrived", async () => {
    const h = harness([item("running"), item("running", {}, "i2")]);
    const s = h.connect("u1");
    h.watch(s, "i1");
    h.watch(s, "i2");
    s.sent.length = 0;
    await h.settle();
    expect(messages(s).filter((m) => m.type === "ci").map((m) => m.itemId)).toEqual(["i2"]);
  });
});

// ─── ResolveInput ─────────────────────────────────────────────────────────────

describe("ResolveInput relay checks", () => {
  const answer = encodeAnswers({ q1: "A", q2: "SECRET-ANSWER-TEXT" });
  const resolve = (commandId: string, over: Record<string, unknown> = {}) =>
    ({ type: "command", commandId, operation: "ResolveInput", input: { itemId: "i1", attemptId: "a1", promptId: "r1", answer, ...over } });
  function setup(items: ItemSnapshot[]) {
    const h = harness(items);
    const s = h.connect("u1");
    const send = (message: unknown) => {
      handleCommand(h.controller, s, parseCommandMessage(JSON.stringify(message)), VIEWERS, 1_000_000);
      return JSON.parse(s.sent.at(-1)!) as Record<string, unknown>;
    };
    return { ...h, s, send };
  }

  it("accepts a valid answer at tier 1 (no confirmation) and queues it", () => {
    const h = setup([item("waiting-input", { pendingInput: pending })]);
    expect(h.send(resolve("c1"))).toEqual({ type: "commandAccepted", commandId: "c1" });
    expect(h.controller.outbox.isQueued("c1")).toBe(true);
  });
  it.each([
    ["an unknown item", [item("waiting-input", { pendingInput: pending })], { itemId: "nope" }, /Unknown item/],
    ["an item not waiting for input", [item("running")], {}, /not waiting/],
    ["an item with no pending prompt", [item("waiting-input")], {}, /no pending prompt/],
    ["a stale attempt", [item("waiting-input", { pendingInput: pending })], { attemptId: "a0" }, /no longer pending/],
    ["a stale prompt", [item("waiting-input", { pendingInput: pending })], { promptId: "r0" }, /no longer pending/],
    ["an answer that is not JSON", [item("waiting-input", { pendingInput: pending })], { answer: "SECRET-ANSWER-TEXT" }, /does not match/],
    ["an answer missing a question", [item("waiting-input", { pendingInput: pending })], { answer: encodeAnswers({ q1: "A" }) }, /does not match/],
    ["an answer to an unknown question", [item("waiting-input", { pendingInput: pending })], { answer: encodeAnswers({ q1: "A", q2: "x", q3: "y" }) }, /does not match/],
    ["several answers to a single-select question", [item("waiting-input", { pendingInput: pending })], { answer: encodeAnswers({ q1: ["A", "B"], q2: "x" }) }, /does not match/],
  ])("rejects %s as invalid, without quoting the answer", (_label, items, over, message) => {
    const h = setup(items);
    const reply = h.send(resolve("c1", over));
    expect(reply).toMatchObject({ type: "commandRejected", commandId: "c1", code: "invalid", message: expect.stringMatching(message) });
    expect(JSON.stringify(reply)).not.toContain("SECRET-ANSWER-TEXT");
    expect(h.controller.outbox.isQueued("c1")).toBe(false);
  });
  it("replays an accepted commandId after the prompt is resolved instead of rejecting it", () => {
    const h = setup([item("waiting-input", { pendingInput: pending })]);
    h.send(resolve("c1"));
    h.ingest({ kind: "changes", fromSequence: 1, watermark: 2, items: [item("running", { resourceVersion: 6 })] });
    expect(h.send(resolve("c1"))).toEqual({ type: "commandAccepted", commandId: "c1" });
  });
  it("never logs the answer", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    try {
      const h = setup([item("waiting-input", { pendingInput: pending })]);
      h.send(resolve("c1"));
      h.send(resolve("c2", { promptId: "r0" }));
      const logged = spies.flatMap((s) => s.mock.calls.flat().map(String)).join("\n");
      expect(logged).not.toContain("SECRET-ANSWER-TEXT");
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
  it("a long answer (16000 chars, JSON-escaped twice) still fits a command message", () => {
    const long = { ...pending, questions: [{ id: "q1", question: "Notes?", options: [], multiSelect: false }] };
    const h = setup([item("waiting-input", { pendingInput: long })]);
    const text = '"'.repeat(3_990);
    const big = encodeAnswers({ q1: text });
    expect(big.length).toBeLessThanOrEqual(16_000);
    expect(h.send(resolve("c1", { answer: big }))).toEqual({ type: "commandAccepted", commandId: "c1" });
  });
});

it("binds Verify output to a unique repository token and rejects oversized or misdirected frames", async () => {
  const key = "s".repeat(40);
  const forward = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, {status:202}));
  const post = (token: string, body = "{}", keys: Record<string,string> = {"org/bob":key}) =>
    handleSdlcRoute(new Request("https://bob.test/api/sdlc/verify-output", {
      method:"POST", body, headers:{authorization:"Bearer "+token, "x-bob-repo":"spoof"},
    }), {...routeEnv(), SDLC_VERIFY_STREAM_KEYS:JSON.stringify(keys),
      SDLC_EDGE:{idFromName:()=>1,get:()=>({fetch:forward})}} as unknown as SdlcRouteEnv, async()=>null);
  expect((await post(TOKEN, "{}", {"org/bob":TOKEN})).status).toBe(401);
  expect((await post(key,"{}", {a:key,b:key})).status).toBe(401);
  expect((await post(key, "x".repeat(49153))).status).toBe(413);
  expect((await post(key)).status).toBe(202);
  expect(forward).toHaveBeenCalledTimes(1);
  const headers = new Headers(forward.mock.calls[0]![1].headers);
  expect(headers.get("x-bob-repo")).toBe("org/bob");
  expect(headers.get("authorization")).toBeNull();
});

it("sends matching Verify streams only to still-authorized watchers, without changing item state", async () => {
  const sha="a".repeat(40);
  const snapshot=item("validating",{
    execution:{...item("running").execution!,target:{...target,repository:{...target.repository,repositoryId:"org/bob"}}},
    release:{attemptId:"a1",headSha:sha,stage:"checks-running",autoMerge:false,updatedAt:"today"},
  });
  const h=harness([snapshot],new PipelineSource({
    SDLC_PIPELINES: JSON.stringify({"org/bob":{verify:"repo",scope:"suite"}})
  }));
  const before=h.controller.store.item("i1");
  const viewer=h.connect("u1"), revoked=h.connect("u2"), idle=h.connect("u1");
  h.watch(viewer,"i1");
  h.watch(revoked,"i1");
  await h.settle();
  viewer.sent.length = revoked.sent.length = 0;
  const frame={repositoryId:"repo",scopeId:"suite",sha,runId:"job",sequence:1,status:"running",lines:["ok 1"]};
  h.edge.ingestOutput("org/bob",{...frame,sha:"b".repeat(40)});
  expect(h.edge.ingestOutput("org/bob",frame)).toBe(true);
  h.setViewers("u1");
  await h.settle();
  expect(messages(viewer)).toMatchObject([{type:"pipeline",sha,output:[{lines:["ok 1"]}]}]);
  expect(revoked.sent).toEqual([]);
  expect(idle.sent).toEqual([]);
  expect(h.controller.store.item("i1")).toEqual(before);
});

const watchedHead = "a".repeat(40);
const writer = "x".repeat(40);

const pipelineRoute = {
  workspaceId: "w",
  target,
  eventSource: "bob-pipeline",
  verify: "repo",
  scope: "suite",
};

const feedEnv = {
  SDLC_EDGE_WORKSPACE_ID: "w",
  SDLC_EDGE_INGEST_TOKEN: TOKEN,
  SDLC_PIPELINES: JSON.stringify({ product: pipelineRoute }),
  SDLC_EVENT_ORIGIN: "https://events.example",
  SDLC_EVENT_WRITER_KEYS: JSON.stringify({ "bob-pipeline": writer }),
  SDLC_VERIFY_TOKEN: "v".repeat(40),
  SDLC_VERIFY_ORIGIN: "https://verify.example",
};

const watched = item("validating", { publishedSha: watchedHead });

const output = {
  repositoryId: "repo", scopeId: "suite", sha: watchedHead,
  runId: "job", sequence: 1, status: "running", lines: ["sensitive output"],
};

it("publishes each watched observation once to its own Bob writer with no private output", async () => {
  const post = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ accepted: 1 }));

  const source = new PipelineSource(feedEnv, (url, init) => init.method === "POST"
    ? post(url, init) : Promise.resolve(Response.json({ reports: [] })));

  const h = harness([watched], source);
  const first = h.connect("u1");

  h.watch(first, "i1");
  h.watch(h.connect("u2"), "i1");
  await h.settle();
  await h.settle();
  expect(post).toHaveBeenCalledTimes(1);

  const [url, init] = post.mock.calls[0]!;

  expect(url).toBe("https://events.example/api/v1/adlc/events/sources/bob-pipeline");
  expect(init).toMatchObject({ method: "POST", redirect: "error", signal: expect.any(AbortSignal) });
  expect(Object.fromEntries(new Headers(init.headers))).toEqual({
    authorization: "Bearer " + writer, "content-type": "application/json",
  });
  expect(JSON.parse(String(init.body))).toEqual({
    id: expect.any(String),
    record: { type: "pipeline", workspaceId: "w", itemId: "i1", attemptId: "a1", sha: watchedHead, reports: [], output: [] },
  });
  expect(h.edge.ingestOutput("product", output)).toBe(true);
  await h.settle();
  await h.settle();
  expect(post).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(post.mock.calls[1]![1].body)).record.output).toEqual([
    { runId: "job", sequence: 1, status: "running", lines: [], at: expect.any(Number) },
  ]);

  const [event] = normalizeEvents(
    { tenantId: "tenant", productId: "bob", source: "bob", appIds: ["mono:bob"], workspaceId: "w" },
    JSON.parse(String(post.mock.calls[1]![1].body)),
  );

  expect(event?.detail).toMatchObject({ kind: "bob.pipeline", itemId: "i1", sha: watchedHead });
  expect(JSON.stringify(post.mock.calls)).not.toContain("sensitive output");
  expect(messages(first).at(-1)).toMatchObject({ output: [{ lines: ["sensitive output"] }] });
  await h.edge.pollCi();
  await h.settle();
  expect(post).toHaveBeenCalledTimes(2);
});

it("distinguishes unavailable from unconfigured while publishing a stream before the provider replies", async () => {
  const source = new PipelineSource(feedEnv);

  expect(source.ingest("product", output)).toBe(true);

  const message = await source.read(watched, [], true);

  expect(message?.reports).toBeNull();
  expect(message?.flights).toBeUndefined();
});

it("never publishes with an unsafe destination, a reused credential, or an ambiguous source", async () => {
  const duplicate = { ...pipelineRoute, target: { ...target, projectId: "other" } };

  for (const override of [
    { SDLC_EVENT_ORIGIN: "http://events.example" },
    { SDLC_EVENT_ORIGIN: "https://user@events.example" },
    { SDLC_EVENT_ORIGIN: "https://events.example/path" },
    { SDLC_EVENT_WRITER_KEYS: undefined },
    { SDLC_EVENT_WRITER_KEYS: JSON.stringify({ "bob-pipeline": writer, other: writer }) },
    { SDLC_EVENT_WRITER_KEYS: JSON.stringify({ "bob-pipeline": TOKEN }) },
    { SDLC_VERIFY_STREAM_KEYS: JSON.stringify({ product: writer }) },
    { SDLC_VERIFY_TOKEN: writer },
    { SDLC_PIPELINES: JSON.stringify({ product: pipelineRoute, duplicate }) },
  ]) {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ reports: [] }));
    const h = harness([watched], new PipelineSource({ ...feedEnv, ...override }, send));
    const viewer = h.connect("u1");

    h.watch(viewer, "i1");
    await h.settle();
    await h.settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![1].method).toBe("GET");
    expect(messages(viewer)).toContainEqual(expect.objectContaining({ type: "pipeline" }));
  }
});

it("retries an unacknowledged observation by ID and issues a new ID after recovery", async () => {
  let now = 50;
  let available = false;
  const sent: string[] = [];

  const source = new PipelineSource(feedEnv, async (_url, init) => {
    if (init.method === "GET") return available ? Response.json({ reports: [] }) : new Response(null, { status: 503 });

    sent.push(String(init.body));

    if (sent.length === 1) throw new Error("connection lost");

    return Response.json({ accepted: 1 });
  }, () => now);

  const h = harness([watched], source);

  h.watch(h.connect("u1"), "i1");
  await h.settle();
  await h.settle();

  for (available of [false, false, true, false]) {
    now += 21_000;
    await h.edge.pollCi();
    await h.settle();
  }

  expect(sent).toHaveLength(4);
  expect(sent[1]).toBe(sent[0]);
  expect(sent.map(body => JSON.parse(body).record.reports)).toEqual([null, null, [], null]);
  expect(new Set(sent.map(body => JSON.parse(body).id)).size).toBe(3);
});

it("rechecks watchers, target, attempt and head before a queued observation leaves the edge", async () => {
  for (const change of ["viewer", "target", "attempt", "sha"]) {
    let release = () => {};

    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const post = vi.fn(async () => {
      await gate;

      return Response.json({ accepted: 1 });
    });

    const source = new PipelineSource(feedEnv, (_url, init) => init.method === "POST"
      ? post() : Promise.resolve(Response.json({ reports: [] })));

    const h = harness([watched], source);

    h.watch(h.connect("u1"), "i1");
    await h.settle();
    expect(post).toHaveBeenCalledTimes(1);
    expect(h.edge.ingestOutput("product", output)).toBe(true);
    const running = h.settle();

    await Promise.resolve();

    const next = { ...watched, resourceVersion: 6 };

    if (change === "viewer") h.setViewers("");

    if (change === "attempt") next.currentAttemptId = "retry";

    if (change === "target") next.execution = { ...watched.execution!, target: { ...target, projectId: "elsewhere" } };

    if (change === "sha") next.publishedSha = "b".repeat(40);

    h.ingest({ kind: "changes", fromSequence: 1, watermark: 2, items: [next] });
    release();
    await running;
    await h.settle();
    expect(post).toHaveBeenCalledTimes(1);
  }
});
