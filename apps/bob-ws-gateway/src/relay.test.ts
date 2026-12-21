import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { PgDialect } from "drizzle-orm/pg-core";
import type { ClientMessage, ServerMessage } from "./protocol.js";

// Mock db
vi.mock("@bob/db/client", () => {
  // Default update chain: supports .set().where() → Promise and
  // .set().where().returning() → Promise<rows>. Tests override per-case.
  const makeUpdateChain = () => ({
    set: vi.fn(() => {
      const whereResult: any = Promise.resolve();
      whereResult.returning = vi.fn(() =>
        Promise.resolve([{ newNextSeq: 2 }]),
      );
      return {
        where: vi.fn(() => whereResult),
      };
    }),
  });
  // Default select chain: .from().leftJoin().where().limit() → Promise<rows>,
  // .from().where().limit() → Promise<rows> (the envelope dup check), and
  // .from().where().for("update") → Promise<rows> (the single-writer lock —
  // defaults to a "running" session so status transitions apply).
  const makeSelectChain = () => ({
    from: vi.fn(() => ({
      leftJoin: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(() => Promise.resolve([])),
        })),
      })),
      where: vi.fn(() => ({
        limit: vi.fn(() => Promise.resolve([])),
        for: vi.fn(() => Promise.resolve([{ status: "running" }])),
      })),
    })),
  });
  // insert().values() is awaited directly in some paths and chained with
  // .onConflictDoUpdate()/.onConflictDoNothing() in others — return a
  // thenable that supports both.
  const makeInsertValuesResult = () => {
    const p: any = Promise.resolve();
    p.onConflictDoUpdate = vi.fn(() => Promise.resolve());
    p.onConflictDoNothing = vi.fn(() => {
      const q: any = Promise.resolve();
      q.returning = vi.fn(() => Promise.resolve([]));
      return q;
    });
    return p;
  };
  const dbObj: any = {
    query: {
      workspaces: { findFirst: vi.fn(() => Promise.resolve({ id: "ws-1", ownerUserId: "user-1" })) },
      workspaceMembers: { findFirst: vi.fn(() => Promise.resolve({ id: "member-1", role: "member" })) },
      chatConversations: { findFirst: vi.fn(), findMany: vi.fn(() => Promise.resolve([])) },
      agentRuns: { findFirst: vi.fn(() => Promise.resolve(null)) },
      gatewayConfig: { findFirst: vi.fn(() => Promise.resolve(null)) },
      planDrafts: { findMany: vi.fn(() => Promise.resolve([])) },
      repositories: { findMany: vi.fn(() => Promise.resolve([])) },
      runnerLeases: { findMany: vi.fn(() => Promise.resolve([])) },
      sessionEvents: { findMany: vi.fn() },
      taskRuns: { findFirst: vi.fn(() => Promise.resolve(null)) },
      workItems: { findFirst: vi.fn(), findMany: vi.fn(() => Promise.resolve([])) },
    },
    update: vi.fn(() => makeUpdateChain()),
    select: vi.fn(() => makeSelectChain()),
    insert: vi.fn(() => ({ values: vi.fn(() => makeInsertValuesResult()) })),
    delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
  };
  // Transactions run the callback against the same mock — tests configure
  // db.select/update/insert as usual and the tx path picks them up.
  dbObj.transaction = vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(dbObj));
  return { db: dbObj };
});

vi.mock("./commit-planning-issues.js", () => ({
  commitSessionPlanningIssues: vi.fn(async () => ({
    committed: 0,
    workspaceId: null,
    tasks: [],
    retry: false,
  })),
}));

import { db } from "@bob/db/client";
import { Relay } from "./relay.js";

// Fake WebSocket that captures sent messages
class FakeWs extends EventEmitter {
  readyState = 1; // OPEN
  sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  receive(msg: ClientMessage) {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
  lastSentMessage(): ServerMessage | null {
    const last = this.sent[this.sent.length - 1];
    return last ? JSON.parse(last) : null;
  }
  sentOfType(type: string): ServerMessage[] {
    return this.sent.map((s) => JSON.parse(s)).filter((m) => m.type === type);
  }
}

describe("Relay", () => {
  let relay: Relay;
  let persistedEvents: any[];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.query.workspaces.findFirst).mockResolvedValue({ id: "ws-1", ownerUserId: "user-1" } as any);
    vi.mocked(db.query.workspaceMembers.findFirst).mockResolvedValue({ id: "member-1", role: "member" } as any);
    persistedEvents = [];
    relay = new Relay({
      heartbeatIntervalMs: 30000,
      persistEvent: async (event) => {
        persistedEvents.push(event);
      },
      validateBrowserToken: async (token) => (token === "good-browser" ? "user-1" : null),
      validateDaemonAuth: async (token, wsId) =>
        token === "good-daemon" && wsId === "ws-1" ? "user-1" : null,
    });
  });

  describe("browser hello", () => {
    it("authenticates and responds with hello_ok", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);

      ws.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      const helloOk = ws.lastSentMessage();
      expect(helloOk?.type).toBe("hello_ok");
      expect((helloOk as any).userId).toBe("user-1");
    });

    it("rejects invalid token and closes connection", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);

      ws.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "bad",
      });
      await new Promise((r) => setImmediate(r));

      const err = ws.lastSentMessage();
      expect(err?.type).toBe("error");
      expect((err as any).code).toBe("AUTH_FAILED");
      expect(ws.readyState).toBe(3); // closed
    });
  });

  describe("pending delivery retry", () => {
    it("sends only one offer when enrichment overlaps another poll", async () => {
      const ws = new FakeWs();
      const conn = { ws, kind: "daemon", userId: "user-1", workspaceId: "ws-1" };
      const poll = relay as unknown as { deliverPendingSessionsToDaemon(conn: unknown): Promise<void> };
      vi.mocked(db.query.chatConversations.findMany).mockResolvedValue([
        { id: "overlap", status: "pending", agentType: "codex", sessionType: "execution", workItemId: "item-1" },
      ] as never);
      vi.mocked(db.query.workItems.findFirst).mockResolvedValue({ description: "Owned" } as never);
      try {
        await Promise.all([poll.deliverPendingSessionsToDaemon(conn), poll.deliverPendingSessionsToDaemon(conn)]);
        expect(ws.sentOfType("session_available")).toHaveLength(1);
      } finally {
        vi.mocked(db.query.chatConversations.findMany).mockResolvedValue([]);
        vi.mocked(db.query.workItems.findFirst).mockReset();
      }
    });

    it("re-offers an unclaimed session after capacity clears without reconnecting", async () => {
      const ws = new FakeWs();
      const conn = { ws, kind: "daemon", userId: "user-1", workspaceId: "ws-1" };
      const poll = relay as unknown as { deliverPendingSessionsToDaemon(conn: unknown): Promise<void> };
      const pending = { id: "capacity-wait", status: "pending", agentType: "codex", sessionType: "execution" };
      vi.mocked(db.query.chatConversations.findMany).mockResolvedValue([pending] as never);
      const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
      try {
        await poll.deliverPendingSessionsToDaemon(conn);
        expect(ws.sentOfType("session_available")).toHaveLength(1);
        // A busy runner does not claim: the DB row remains pending.
        now.mockReturnValue(115_000);
        await poll.deliverPendingSessionsToDaemon(conn);
        expect(ws.sentOfType("session_available")).toHaveLength(1);
        now.mockReturnValue(130_000);
        await poll.deliverPendingSessionsToDaemon(conn);
        expect(ws.sentOfType("session_available")).toHaveLength(2);
        // Claiming removes the row from the pending query.
        vi.mocked(db.query.chatConversations.findMany).mockResolvedValue([]);
        now.mockReturnValue(160_000);
        await poll.deliverPendingSessionsToDaemon(conn);
        expect(ws.sentOfType("session_available")).toHaveLength(2);
      } finally {
        now.mockRestore();
        vi.mocked(db.query.chatConversations.findMany).mockResolvedValue([]);
      }
    });
  });

  describe("pending execution ownership", () => {
    it.each(["ws-1", "foreign", null])("only delivers context to its bound workspace: %s", async (workspaceId) => {
      const ws = new FakeWs();
      vi.mocked(db.query.chatConversations.findMany).mockResolvedValueOnce([
        { id: "pending-1", userId: "user-1", status: "pending", sessionType: "execution", workItemId: "item-1", title: "Cached foreign title", agentType: "codex" },
      ] as never);
      vi.mocked(db.query.workItems.findFirst).mockImplementationOnce((query) => {
        const where = query?.where;
        if (!where || typeof where === "function") throw new Error("Expected scoped predicate");
        const params = new PgDialect().sqlToQuery(where).params;
        return Promise.resolve(params.includes("ws-1") ? { description: "Owned context" } : undefined) as never;
      });
      const conn = { ws, kind: "daemon", userId: "user-1", workspaceId, deliveredSessions: new Map<string, number>() };
      const poll = relay as unknown as { deliverPendingSessionsToDaemon(conn: unknown): Promise<void> };
      await poll.deliverPendingSessionsToDaemon(conn);
      const messages = ws.sentOfType("session_available");
      if (workspaceId === "ws-1") expect(messages).toEqual([expect.objectContaining({ description: "Owned context", workspaceId: "ws-1", workItemId: "item-1" })]);
      else expect(messages).toEqual([]);
    });
  });

  describe("browser workspace subscription", () => {
    it("does not send an invalidation after unsubscribe during its authorization lookup", async () => {
      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));
      let release!: (value: any) => void;
      vi.mocked(db.query.workspaces.findFirst).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }) as never);
      const fanout = relay.notifyWorkspaceEvent({ type: "work_item_dispatched", workspaceId: "ws-1", entityId: "work" });
      browser.receive({ type: "unsubscribe_workspace" });
      await new Promise((r) => setImmediate(r));
      release({ id: "ws-1", ownerUserId: "user-1" });
      await fanout;
      expect(browser.sentOfType("work_item_dispatched")).toHaveLength(0);
    });

    it("withholds host authentication frames from members and rechecks revoked subscriptions", async () => {
      vi.mocked(db.query.workspaces.findFirst).mockResolvedValue({ id: "ws-1", ownerUserId: "user-2" } as any);
      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));
      expect(browser.sentOfType("workspace_snapshot")).toHaveLength(1);
      await (relay as any).broadcastToWorkspace("ws-1", { type: "agent_auth_prompt", workspaceId: "ws-1" });
      expect(browser.sentOfType("agent_auth_prompt")).toHaveLength(0);
      await (relay as any).broadcastToWorkspace("ws-1", { type: "dispatch_state", workspaceId: "ws-1" });
      expect(browser.sentOfType("dispatch_state")).toHaveLength(1);
      vi.mocked(db.query.workspaceMembers.findFirst).mockResolvedValueOnce(undefined);
      await (relay as any).broadcastHostSnapshot("ws-1", { schemaVersion: 1 });
      expect(browser.sentOfType("host_snapshot")).toHaveLength(0);
    });

    it("rejects a nonmember scope without exposing a snapshot or retaining the scope", async () => {
      vi.mocked(db.query.workspaces.findFirst).mockResolvedValueOnce({ id: "foreign", ownerUserId: "user-2" } as any);
      vi.mocked(db.query.workspaceMembers.findFirst).mockResolvedValueOnce(undefined);
      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "foreign" });
      await new Promise((r) => setImmediate(r));
      expect(browser.sentOfType("workspace_snapshot")).toEqual([]);
      expect(browser.sentOfType("error")).toContainEqual(expect.objectContaining({ code: "FORBIDDEN" }));
      expect((relay as any).connections.values().next().value.workspaceSubscribed).toBe(false);
    });

    it("publishes the connected daemon host snapshot to workspace observers", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "hetzner-bob",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
        hostSnapshot: {
          schemaVersion: 1,
          hostId: "hetzner-bob",
          daemonVersion: "0.1.0",
          queueDepth: 0,
          checkedAt: "2026-07-11T18:00:00.000Z",
          providers: [],
        },
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      expect(browser.sentOfType("host_snapshot")).toEqual([
        expect.objectContaining({
          type: "host_snapshot",
          workspaceId: "ws-1",
          snapshot: expect.objectContaining({ hostId: "hetzner-bob" }),
        }),
      ]);
    });

    it("relays a daemon's dispatch_state to workspace observers", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "hetzner-bob",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      daemon.receive({
        type: "dispatch_state",
        requestId: "req-1",
        ok: true,
        running: true,
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      expect(browser.sentOfType("dispatch_state")).toEqual([
        expect.objectContaining({
          type: "dispatch_state",
          workspaceId: "ws-1",
          requestId: "req-1",
          ok: true,
          running: true,
        }),
      ]);
    });

    it("ignores a dispatch_state forged by a browser", async () => {
      // Only a daemon may report the runner's state. A browser that could
      // forge one would tell the whole workspace the runner is up when it is
      // not — the exact lie the circuit breaker exists to prevent.
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "hetzner-bob",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const attacker = new FakeWs();
      relay.handleConnection(attacker as any);
      attacker.receive({
        type: "hello",
        clientId: "web",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      attacker.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      const observer = new FakeWs();
      relay.handleConnection(observer as any);
      observer.receive({
        type: "hello",
        clientId: "web2",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      observer.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      attacker.receive({
        type: "dispatch_state",
        requestId: "forged",
        ok: true,
        running: true,
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      expect(observer.sentOfType("dispatch_state")).toEqual([]);
    });

    it("reports no daemon rather than dropping a dispatch_control silently", () => {
      // The caller turns false into "host offline" for the operator; dropping
      // it would leave them watching a spinner that never resolves.
      expect(
        relay.requestDispatchControl("ws-nobody", {
          type: "dispatch_control",
          requestId: "req-1",
          action: "start",
        }),
      ).toBe(false);
    });

    it("delivers a dispatch_control to the workspace's daemon", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "hetzner-bob",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const delivered = relay.requestDispatchControl("ws-1", {
        type: "dispatch_control",
        requestId: "req-2",
        action: "stop",
      });

      expect(delivered).toBe(true);
      expect(daemon.sentOfType("dispatch_control")).toEqual([
        expect.objectContaining({ requestId: "req-2", action: "stop" }),
      ]);
    });

    it("reports no daemon rather than dropping a proxy_control silently", () => {
      expect(
        relay.requestProxyControl("ws-nobody", {
          type: "proxy_control",
          requestId: "req-p1",
          action: "refresh",
          accountId: "claude-1",
        }),
      ).toBe(false);
    });

    it("delivers a proxy_control to the workspace's daemon", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "hetzner-bob",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const delivered = relay.requestProxyControl("ws-1", {
        type: "proxy_control",
        requestId: "req-p2",
        action: "disable",
        accountId: "claude-1",
      });

      expect(delivered).toBe(true);
      expect(daemon.sentOfType("proxy_control")).toEqual([
        expect.objectContaining({ requestId: "req-p2", action: "disable", accountId: "claude-1" }),
      ]);
    });

    it("relays a daemon's proxy_control_result to workspace observers, and ignores a browser's", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "hetzner-bob",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      daemon.receive({ type: "proxy_control_result", requestId: "req-p3", ok: false, detail: "HTTP 401" } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      expect(browser.sentOfType("proxy_control_result")).toEqual([
        expect.objectContaining({ workspaceId: "ws-1", requestId: "req-p3", ok: false, detail: "HTTP 401" }),
      ]);

      // A browser forging a result must not be believed by the rest of the workspace.
      browser.receive({ type: "proxy_control_result", requestId: "forged", ok: true } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      expect(browser.sentOfType("proxy_control_result")).toHaveLength(1);
    });

    it("reports no daemon for a sign-in rather than waiting", async () => {
      await expect(
        relay.requestProxySignIn("ws-nobody", { type: "proxy_sign_in", requestId: "si-0", step: "start", provider: "claude" }),
      ).resolves.toBe("offline");
    });

    it("returns a sign-in answer to the request that asked and never broadcasts the URL", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({ type: "hello", clientId: "hetzner-bob", deviceType: "daemon", token: "good-daemon", workspaceId: "ws-1" } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      const answer = relay.requestProxySignIn("ws-1", { type: "proxy_sign_in", requestId: "si-1", step: "start", provider: "claude" });
      expect(daemon.sentOfType("proxy_sign_in")).toEqual([
        expect.objectContaining({ requestId: "si-1", step: "start", provider: "claude" }),
      ]);

      // A browser cannot answer for the daemon.
      browser.receive({ type: "proxy_sign_in_result", requestId: "si-1", ok: true, signIn: { step: "start", status: "ok" } } as ClientMessage);
      await new Promise((r) => setImmediate(r));

      daemon.receive({
        type: "proxy_sign_in_result",
        requestId: "si-1",
        ok: true,
        signIn: { step: "start", status: "pending", state: "st-1", url: "https://claude.ai/oauth/authorize?x=1" },
      } as ClientMessage);
      await expect(answer).resolves.toMatchObject({ ok: true, signIn: { status: "pending", url: "https://claude.ai/oauth/authorize?x=1" } });

      await new Promise((r) => setImmediate(r));
      expect(browser.sentOfType("proxy_sign_in_result")).toEqual([]);
      expect(JSON.stringify(browser.sent)).not.toContain("oauth/authorize");
    });

    it("times out a sign-in the daemon never answers", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({ type: "hello", clientId: "hetzner-bob", deviceType: "daemon", token: "good-daemon", workspaceId: "ws-1" } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      await expect(
        relay.requestProxySignIn("ws-1", { type: "proxy_sign_in", requestId: "si-2", step: "status", state: "st-1" }, 10),
      ).resolves.toBe("timeout");
    });

    it("returns proxy logs to the caller only, and only as the kind of answer asked for", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({ type: "hello", clientId: "hetzner-bob", deviceType: "daemon", token: "good-daemon", workspaceId: "ws-1" } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      const answer = relay.requestProxyLogs("ws-1", { type: "proxy_logs", requestId: "lg-1", limit: 20 }, 200);
      expect(daemon.sentOfType("proxy_logs")).toEqual([expect.objectContaining({ requestId: "lg-1", limit: 20 })]);

      // A sign-in answer under the logs request's id is not the answer asked for.
      daemon.receive({ type: "proxy_sign_in_result", requestId: "lg-1", ok: true } as ClientMessage);
      daemon.receive({ type: "proxy_logs_result", requestId: "lg-1", ok: true, logs: { lines: ["line one"], latest: 5 } } as ClientMessage);
      await expect(answer).resolves.toMatchObject({ type: "proxy_logs_result", ok: true, logs: { lines: ["line one"] } });
      await new Promise((r) => setImmediate(r));
      expect(JSON.stringify(browser.sent)).not.toContain("line one");
    });

    it("answers proxy management privately and writes a change to account history with its user", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({ type: "hello", clientId: "hetzner-bob", deviceType: "daemon", token: "good-daemon", workspaceId: "ws-1" } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      const browser = new FakeWs();
      relay.handleConnection(browser as any);
      browser.receive({ type: "hello", clientId: "web", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));
      browser.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));
      vi.mocked(db.insert).mockClear();

      const read = relay.requestProxyManage("ws-1", { type: "proxy_manage", requestId: "pm-1", action: "client_pools_get" }, { actor: "user-1" }, 200);
      expect(daemon.sentOfType("proxy_manage")).toEqual([expect.objectContaining({ requestId: "pm-1", action: "client_pools_get" })]);
      // A browser cannot answer for the daemon, and a logs answer is not a manage answer.
      browser.receive({ type: "proxy_manage_result", requestId: "pm-1", ok: true } as ClientMessage);
      daemon.receive({ type: "proxy_logs_result", requestId: "pm-1", ok: true } as ClientMessage);
      daemon.receive({ type: "proxy_manage_result", requestId: "pm-1", ok: true, etag: '"e1"', data: { kind: "client_pools", pools: [], clientKeyCount: 6, knownFingerprints: [], stats: {} } } as ClientMessage);
      await expect(read).resolves.toMatchObject({ ok: true, etag: '"e1"', data: { kind: "client_pools", clientKeyCount: 6 } });
      await new Promise((r) => setImmediate(r));
      expect(JSON.stringify(browser.sent)).not.toContain("clientKeyCount");
      // Reads write no history.
      expect(db.insert).not.toHaveBeenCalled();

      const write = relay.requestProxyManage(
        "ws-1",
        { type: "proxy_manage", requestId: "pm-2", action: "routing_set", params: { routing: { field: "strategy", value: "fill-first" }, etag: '"e1"' } },
        { actor: "user-1" },
        200,
      );
      daemon.receive({ type: "proxy_manage_result", requestId: "pm-2", ok: true } as ClientMessage);
      await expect(write).resolves.toMatchObject({ ok: true });
      await new Promise((r) => setImmediate(r));
      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it("writes a proxy_control action to history once its result arrives", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({ type: "hello", clientId: "hetzner-bob", deviceType: "daemon", token: "good-daemon", workspaceId: "ws-1" } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      vi.mocked(db.insert).mockClear();
      relay.requestProxyControl("ws-1", { type: "proxy_control", requestId: "pc-1", action: "disable", accountId: "claude-1" }, { actor: "user-1" });
      expect(db.insert).not.toHaveBeenCalled();
      daemon.receive({ type: "proxy_control_result", requestId: "pc-1", ok: true } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      expect(db.insert).toHaveBeenCalledTimes(1);
      // The same result again writes nothing more.
      daemon.receive({ type: "proxy_control_result", requestId: "pc-1", ok: true } as ClientMessage);
      await new Promise((r) => setImmediate(r));
      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it("includes planning draft and produced task counts in workspace snapshots", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([
        {
          id: "11111111-1111-4111-8111-111111111111",
          userId: "user-1",
          status: "stopped",
          agentType: "planner",
          sessionType: "planning",
          title: "Plan dashboard",
          lastActivityAt: "2026-05-31T12:00:00.000Z",
          workItemId: null,
          workItemIdentifierSnapshot: null,
        },
      ]);
      (db.query.planDrafts.findMany as any).mockResolvedValueOnce([
        {
          id: "draft-1",
          sessionId: "11111111-1111-4111-8111-111111111111",
          status: "draft",
        },
        {
          id: "draft-2",
          sessionId: "11111111-1111-4111-8111-111111111111",
          status: "committed",
        },
      ]);

      const ws = new FakeWs();
      relay.handleConnection(ws as any);
      ws.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      ws.receive({ type: "subscribe_workspace" });
      await new Promise((r) => setImmediate(r));

      const [snapshot] = ws.sentOfType("workspace_snapshot");
      expect((snapshot as any).sessions[0]).toMatchObject({
        sessionId: "11111111-1111-4111-8111-111111111111",
        draftCount: 1,
        producedTaskCount: 1,
      });
    });

    it("scopes workspace snapshots to the requested workspace", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([
        {
          id: "11111111-1111-4111-8111-111111111111",
          userId: "user-1",
          status: "running",
          agentType: "codex",
          sessionType: "execution",
          title: "In workspace",
          lastActivityAt: "2026-05-31T12:00:00.000Z",
          repositoryId: "repo-1",
          workItemId: null,
          workItemIdentifierSnapshot: "BOB-1",
          planningWorkspaceId: null,
        },
        {
          id: "22222222-2222-4222-8222-222222222222",
          userId: "user-1",
          status: "running",
          agentType: "codex",
          sessionType: "execution",
          title: "Other workspace",
          lastActivityAt: "2026-05-31T12:00:00.000Z",
          repositoryId: "repo-2",
          workItemId: null,
          workItemIdentifierSnapshot: "OTHER-1",
          planningWorkspaceId: null,
        },
        {
          id: "33333333-3333-4333-8333-333333333333",
          userId: "user-1",
          status: "stopped",
          agentType: "planner",
          sessionType: "planning",
          title: "Planning in workspace",
          lastActivityAt: "2026-05-31T12:00:00.000Z",
          repositoryId: null,
          workItemId: null,
          workItemIdentifierSnapshot: null,
          planningWorkspaceId: "workspace-1",
        },
        {
          id: "44444444-4444-4444-8444-444444444444",
          userId: "user-1",
          status: "stopped",
          agentType: "planner",
          sessionType: "planning",
          title: "Planning elsewhere",
          lastActivityAt: "2026-05-31T12:00:00.000Z",
          repositoryId: null,
          workItemId: null,
          workItemIdentifierSnapshot: null,
          planningWorkspaceId: "workspace-2",
        },
      ]);
      (db.query.repositories.findMany as any).mockResolvedValueOnce([
        { id: "repo-1", workspaceId: "workspace-1" },
        { id: "repo-2", workspaceId: "workspace-2" },
      ]);

      const ws = new FakeWs();
      relay.handleConnection(ws as any);
      ws.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      ws.receive({ type: "subscribe_workspace", workspaceId: "workspace-1" });
      await new Promise((r) => setImmediate(r));

      const [snapshot] = ws.sentOfType("workspace_snapshot");
      expect((snapshot as any).sessions.map((session: any) => session.sessionId)).toEqual([
        "11111111-1111-4111-8111-111111111111",
        "33333333-3333-4333-8333-333333333333",
      ]);
    });

    it("does not broadcast out-of-scope session status changes to workspace subscribers", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([]);
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: "22222222-2222-4222-8222-222222222222",
        userId: "user-1",
        status: "running",
        agentType: "codex",
        sessionType: "execution",
        title: "Other workspace",
        repositoryId: "repo-2",
        workItemId: null,
        workItemIdentifierSnapshot: "OTHER-1",
        planningWorkspaceId: null,
      });
      (db.query.repositories.findMany as any).mockResolvedValueOnce([
        { id: "repo-2", workspaceId: "workspace-2" },
      ]);

      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      browserWs.receive({ type: "subscribe_workspace", workspaceId: "workspace-1" });
      await new Promise((r) => setImmediate(r));

      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      daemonWs.receive({
        type: "session_status",
        sessionId: "22222222-2222-4222-8222-222222222222",
        status: "idle",
      });
      await new Promise((r) => setImmediate(r));

      expect(browserWs.sentOfType("session_status_changed")).toHaveLength(0);
    });

    it("broadcasts planning draft and produced task counts on session status changes", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([]);
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: "33333333-3333-4333-8333-333333333333",
        userId: "user-1",
        status: "running",
        agentType: "planner",
        sessionType: "planning",
        title: "Planning in workspace",
        repositoryId: null,
        workItemId: null,
        workItemIdentifierSnapshot: null,
        planningWorkspaceId: "workspace-1",
      });
      (db.query.planDrafts.findMany as any).mockResolvedValueOnce([
        {
          id: "draft-1",
          sessionId: "33333333-3333-4333-8333-333333333333",
          status: "draft",
        },
        {
          id: "draft-2",
          sessionId: "33333333-3333-4333-8333-333333333333",
          status: "committed",
        },
      ]);

      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      browserWs.receive({ type: "subscribe_workspace", workspaceId: "workspace-1" });
      await new Promise((r) => setImmediate(r));

      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      daemonWs.receive({
        type: "session_status",
        sessionId: "33333333-3333-4333-8333-333333333333",
        status: "idle",
      });
      await new Promise((r) => setImmediate(r));

      const [statusChanged] = browserWs.sentOfType("session_status_changed");
      expect(statusChanged).toMatchObject({
        sessionId: "33333333-3333-4333-8333-333333333333",
        draftCount: 1,
        producedTaskCount: 1,
      });
    });
  });

  describe("daemon hello", () => {
    it("requires workspaceId", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);

      ws.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        // workspaceId missing
      });
      await new Promise((r) => setImmediate(r));

      const err = ws.lastSentMessage();
      expect(err?.type).toBe("error");
      expect((err as any).code).toBe("AUTH_FAILED");
    });

    it("authenticates with valid api key and workspaceId", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);

      ws.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      const helloOk = ws.lastSentMessage();
      expect(helloOk?.type).toBe("hello_ok");
    });
  });

  describe("browser subscribe", () => {
    it("verifies session ownership before subscribing", async () => {
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: "11111111-1111-4111-8111-111111111111",
        userId: "user-2", // different user
        nextSeq: 5,
        status: "running",
      });

      const ws = new FakeWs();
      relay.handleConnection(ws as any);
      ws.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      ws.receive({ type: "subscribe", sessionId: "11111111-1111-4111-8111-111111111111", lastAckSeq: 0 });
      await new Promise((r) => setImmediate(r));

      const errors = ws.sentOfType("error");
      expect(errors.some((e) => (e as any).code === "ACCESS_DENIED")).toBe(true);
    });

    it("replays missed events on subscribe", async () => {
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: "11111111-1111-4111-8111-111111111111",
        userId: "user-1",
        nextSeq: 5,
        status: "running",
      });
      (db.query.sessionEvents.findMany as any).mockResolvedValueOnce([
        {
          sessionId: "11111111-1111-4111-8111-111111111111",
          seq: 3,
          eventType: "output_chunk",
          direction: "agent",
          payload: { data: "hi" },
          createdAt: new Date("2026-04-10T00:00:00.000Z"),
        },
        {
          sessionId: "11111111-1111-4111-8111-111111111111",
          seq: 4,
          eventType: "output_chunk",
          direction: "agent",
          payload: { data: "there" },
          createdAt: new Date("2026-04-10T00:00:01.000Z"),
        },
      ]);

      const ws = new FakeWs();
      relay.handleConnection(ws as any);
      ws.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      ws.receive({ type: "subscribe", sessionId: "11111111-1111-4111-8111-111111111111", lastAckSeq: 2 });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      const events = ws.sentOfType("event");
      expect(events.length).toBe(2);
      expect((events[0] as any).seq).toBe(3);
      expect((events[1] as any).seq).toBe(4);
    });
  });

  describe("session event relay", () => {
    it("persists and forwards daemon events to subscribers", async () => {
      // Set up a daemon
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      // Session exists owned by user-1 in workspace ws-1
      (db.query.chatConversations.findFirst as any)
        .mockResolvedValueOnce({
          id: "11111111-1111-4111-8111-111111111111",
          userId: "user-1",
          nextSeq: 1,
          status: "running",
        })
        .mockResolvedValueOnce({
          id: "11111111-1111-4111-8111-111111111111",
          userId: "user-1",
          nextSeq: 1,
          status: "running",
          // workspace lookup for daemon routing
        });
      (db.query.sessionEvents.findMany as any).mockResolvedValueOnce([]);

      // Set up a subscriber
      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      browserWs.receive({ type: "subscribe", sessionId: "11111111-1111-4111-8111-111111111111", lastAckSeq: 0 });
      await new Promise((r) => setImmediate(r));

      // Daemon sends an event
      daemonWs.receive({
        type: "session_event",
        sessionId: "11111111-1111-4111-8111-111111111111",
        eventType: "output_chunk",
        direction: "agent",
        payload: { data: "hello" },
      });
      await new Promise((r) => setImmediate(r));

      // Event was persisted
      expect(persistedEvents.length).toBe(1);
      expect(persistedEvents[0].sessionId).toBe("11111111-1111-4111-8111-111111111111");

      // Event was forwarded to the browser subscriber
      const forwarded = browserWs.sentOfType("event");
      expect(forwarded.length).toBeGreaterThan(0);
      expect((forwarded[forwarded.length - 1] as any).payload.data).toBe("hello");
    });

    it("notifies workspace subscribers when a session event is appended", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([]);

      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      browserWs.receive({ type: "subscribe_workspace", workspaceId: "workspace-1" });
      await new Promise((r) => setImmediate(r));

      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: "11111111-1111-4111-8111-111111111111",
        userId: "user-1",
        status: "running",
        agentType: "codex",
        sessionType: "execution",
        title: "Realtime dashboard",
        repositoryId: null,
        workItemId: "work-item-1",
        workItemIdentifierSnapshot: "BOB-1",
        planningWorkspaceId: null,
      });
      (db.query.workItems.findMany as any).mockResolvedValueOnce([
        { id: "work-item-1", workspaceId: "workspace-1" },
      ]).mockResolvedValueOnce([
        { id: "work-item-1", workspaceId: "workspace-1" },
      ]);

      daemonWs.receive({
        type: "session_event",
        sessionId: "11111111-1111-4111-8111-111111111111",
        eventType: "output_chunk",
        direction: "agent",
        payload: { data: "progress" },
      });
      await new Promise((r) => setImmediate(r));

      const updates = browserWs.sentOfType("session_status_changed");
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        sessionId: "11111111-1111-4111-8111-111111111111",
        status: "running",
        title: "Realtime dashboard",
        workItemId: "work-item-1",
        workItemIdentifier: "BOB-1",
      });
      expect(browserWs.sentOfType("session_event_appended")).toEqual([
        expect.objectContaining({
          type: "session_event_appended",
          workspaceId: "workspace-1",
          entityId: "11111111-1111-4111-8111-111111111111",
        }),
      ]);
    });
  });

  describe("session nudge", () => {
    it("notifies workspace subscribers when work is dispatched", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([]);

      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      browserWs.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      await relay.nudgeSession({
        sessionId: "sess-99",
        workspaceId: "ws-1",
        workingDirectory: "/tmp/work",
        agentType: "claude",
        title: "P1-8: Run task",
      });

      expect(browserWs.sentOfType("work_item_dispatched")).toEqual([
        expect.objectContaining({
          type: "work_item_dispatched",
          workspaceId: "ws-1",
          entityId: "sess-99",
        }),
      ]);
    });

    it("pushes session_available to the right daemon", async () => {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      vi.mocked(db.query.chatConversations.findFirst).mockReset().mockResolvedValue({ workItemId: "item-1" } as never);
      vi.mocked(db.query.workItems.findFirst).mockReset().mockImplementationOnce((query) => {
        const where = query?.where;
        if (!where || typeof where === "function") throw new Error("Expected scoped predicate");
        const params = new PgDialect().sqlToQuery(where).params;
        expect(params).toContain("ws-1");
        return Promise.resolve({ id: "item-1" }) as never;
      });

      await relay.nudgeSession({
        sessionId: "sess-99",
        workspaceId: "ws-1",
        workingDirectory: "/tmp/work",
        agentType: "claude",
        title: "new idea",
      });

      const nudges = daemonWs.sentOfType("session_available");
      expect(nudges.length).toBe(1);
      expect((nudges[0] as any).sessionId).toBe("sess-99");
      expect(nudges[0]).toMatchObject({ workspaceId: "ws-1", workItemId: "item-1" });
    });

    it("silently drops nudge when daemon is offline", () => {
      // No daemon connected
      expect(() =>
        relay.nudgeSession({
          sessionId: "sess-99",
          workspaceId: "ws-1",
          workingDirectory: "/tmp",
          agentType: "claude",
        }),
      ).not.toThrow();
    });
  });

  describe("workspace events", () => {
    it("broadcasts queue order changes to matching workspace subscribers", async () => {
      (db.query.chatConversations.findMany as any).mockResolvedValueOnce([]);

      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      browserWs.receive({ type: "subscribe_workspace", workspaceId: "ws-1" });
      await new Promise((r) => setImmediate(r));

      await relay.notifyWorkspaceEvent({
        type: "queue_order_changed",
        workspaceId: "ws-1",
        entityId: "task-1",
      });

      expect(browserWs.sentOfType("queue_order_changed")).toEqual([
        expect.objectContaining({
          type: "queue_order_changed",
          workspaceId: "ws-1",
          entityId: "task-1",
        }),
      ]);
    });
  });

  describe("daemon superseding", () => {
    it("closes the old daemon when a new one connects for the same workspace", async () => {
      const daemon1 = new FakeWs();
      relay.handleConnection(daemon1 as any);
      daemon1.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      const daemon2 = new FakeWs();
      relay.handleConnection(daemon2 as any);
      daemon2.receive({
        type: "hello",
        clientId: "d2",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      // Old daemon should have received a SUPERSEDED error and been closed
      const errors = daemon1.sentOfType("error");
      expect(errors.some((e: any) => e.code === "SUPERSEDED")).toBe(true);
      expect(daemon1.readyState).toBe(3); // closed
    });
  });

  describe("unauth gate", () => {
    it("rejects subscribe before hello with NOT_AUTHENTICATED", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);

      ws.receive({ type: "subscribe", sessionId: "s", lastAckSeq: 0 });
      await new Promise((r) => setImmediate(r));

      const errors = ws.sentOfType("error");
      expect(errors.some((e: any) => e.code === "NOT_AUTHENTICATED")).toBe(true);
    });

    it("rejects input before hello with NOT_AUTHENTICATED", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);

      ws.receive({ type: "input", sessionId: "s", clientInputId: "i", data: "x" });
      await new Promise((r) => setImmediate(r));

      const errors = ws.sentOfType("error");
      expect(errors.some((e: any) => e.code === "NOT_AUTHENTICATED")).toBe(true);
    });
  });

  describe("cross-kind device restriction", () => {
    it("rejects browser sending session_event", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);
      ws.receive({ type: "hello", clientId: "c1", deviceType: "web", token: "good-browser" });
      await new Promise((r) => setImmediate(r));

      ws.receive({
        type: "session_event",
        sessionId: "s",
        eventType: "output_chunk",
        direction: "agent",
        payload: { data: "x" },
      });
      await new Promise((r) => setImmediate(r));

      const errors = ws.sentOfType("error");
      expect(errors.some((e: any) => e.code === "INVALID_FOR_DEVICE")).toBe(true);
    });

    it("rejects daemon sending subscribe", async () => {
      const ws = new FakeWs();
      relay.handleConnection(ws as any);
      ws.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      ws.receive({ type: "subscribe", sessionId: "s", lastAckSeq: 0 });
      await new Promise((r) => setImmediate(r));

      const errors = ws.sentOfType("error");
      expect(errors.some((e: any) => e.code === "INVALID_FOR_DEVICE")).toBe(true);
    });
  });

  describe("stop session", () => {
    const SESSION_ID = "22222222-2222-4222-8222-222222222222";

    // Session lookup used by requestSessionStop: select().from().leftJoin().where().limit()
    const mockSessionLookup = (rows: any[]) => {
      (db.select as any).mockReturnValueOnce({
        from: vi.fn(() => ({
          leftJoin: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(() => Promise.resolve(rows)),
            })),
          })),
        })),
      });
    };

    const connectDaemon = async () => {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      return daemonWs;
    };

    const connectBrowser = async () => {
      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));
      return browserWs;
    };

    it("relays stop_session to the session's daemon and acks the browser", async () => {
      const daemonWs = await connectDaemon();
      const browserWs = await connectBrowser();

      mockSessionLookup([{ sessionUserId: "user-1", workspaceId: "ws-1" }]);

      browserWs.receive({ type: "stop_session", sessionId: SESSION_ID });
      await new Promise((r) => setImmediate(r));

      const daemonStops = daemonWs.sentOfType("session_stop");
      expect(daemonStops).toHaveLength(1);
      expect((daemonStops[0] as any).sessionId).toBe(SESSION_ID);

      const acks = browserWs.sentOfType("session_stopped");
      expect(acks).toHaveLength(1);
      expect((acks[0] as any).sessionId).toBe(SESSION_ID);
    });

    it("retains stop intent and reports undelivered cancellation when the daemon is offline", async () => {
      const browserWs = await connectBrowser();

      mockSessionLookup([{ sessionUserId: "user-1", workspaceId: "ws-1" }]);

      browserWs.receive({ type: "stop_session", sessionId: SESSION_ID });
      await new Promise((r) => setImmediate(r));

      expect(browserWs.sentOfType("session_stopped")).toHaveLength(0);
      expect(browserWs.sentOfType("error").some((event: any) => event.code === "STOP_NOT_DELIVERED")).toBe(true);
      expect(db.update).toHaveBeenCalled();
    });

    it("redelivers durable stopping intent on reconnect claims and replayed running status", async () => {
      const daemonWs = await connectDaemon();
      (db.query.chatConversations.findFirst as any).mockResolvedValue({ id: SESSION_ID, userId: "user-1", status: "stopping" });
      daemonWs.receive({ type: "session_claimed", sessionId: SESSION_ID });
      await new Promise((r) => setImmediate(r));
      daemonWs.receive({ type: "session_status", sessionId: SESSION_ID, status: "running" });
      await new Promise((r) => setImmediate(r));
      expect(daemonWs.sentOfType("session_stop")).toHaveLength(2);
    });

    it("rejects stop_session for a session the user doesn't own", async () => {
      const browserWs = await connectBrowser();

      mockSessionLookup([{ sessionUserId: "someone-else", workspaceId: "ws-1" }]);

      browserWs.receive({ type: "stop_session", sessionId: SESSION_ID });
      await new Promise((r) => setImmediate(r));

      const errors = browserWs.sentOfType("error");
      expect(errors.some((e: any) => e.code === "SESSION_NOT_FOUND")).toBe(true);
      expect(browserWs.sentOfType("session_stopped")).toHaveLength(0);
    });

    it("rejects stop_session from daemons", async () => {
      const daemonWs = await connectDaemon();

      daemonWs.receive({ type: "stop_session", sessionId: SESSION_ID });
      await new Promise((r) => setImmediate(r));

      const errors = daemonWs.sentOfType("error");
      expect(errors.some((e: any) => e.code === "INVALID_FOR_DEVICE")).toBe(true);
    });
  });

  describe("session error status", () => {
    it("persists lastError and syncs task_run as failed on an error status", async () => {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      const SID = "33333333-3333-4333-8333-333333333333";
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: SID,
        userId: "user-1",
        status: "running",
        workItemId: "wi-1",
        agentType: "claude",
      });
      (db.query.taskRuns.findFirst as any) = vi.fn(() =>
        Promise.resolve({ id: "tr-1", workItemId: "wi-1" }),
      );

      // Capture every .set() payload across the status handler's DB writes.
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          return { where: () => Promise.resolve() };
        },
      }));

      daemonWs.receive({
        type: "session_status",
        sessionId: SID,
        status: "error",
        summary: { code: "AGENT_ERROR", error: "boom: agent exited 1" },
      } as any);
      await new Promise((r) => setImmediate(r));

      // chatConversations got status "error" + a structured lastError
      const convUpdate = setPayloads.find((p) => p.lastError);
      expect(convUpdate?.status).toBe("error");
      expect(convUpdate?.lastError?.message).toBe("boom: agent exited 1");
      expect(convUpdate?.lastError?.code).toBe("AGENT_ERROR");

      // task_run got the enum-safe "failed" (not "error") + the reason
      const taskUpdate = setPayloads.find(
        (p) => p.status === "failed" && "blockedReason" in p,
      );
      expect(taskUpdate?.blockedReason).toBe("boom: agent exited 1");
    });

    it.each([true, false])("blocks a deterministic branch admission failure instead of retrying another provider (task run: %s)", async (hasTaskRun) => {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello", clientId: "d1", deviceType: "daemon",
        token: "good-daemon", workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      const SID = "55555555-5555-4555-8555-555555555555";
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: SID, userId: "user-1", status: "starting", workItemId: "wi-1", agentType: "codex",
      });
      (db.query.taskRuns.findFirst as any) = vi.fn(() =>
        Promise.resolve(hasTaskRun ? { id: "tr-1", workItemId: "wi-1" } : null),
      );
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          return { where: () => Promise.resolve() };
        },
      }));
      daemonWs.receive({
        type: "session_status", sessionId: SID, status: "error",
        summary: {
          code: "INVALID_BRANCH", phase: "worktree_admission", modelStarted: false, retryable: false,
          error: "Session branch must be a valid Git branch of at most 240 bytes",
        },
      } as any);
      await new Promise((r) => setImmediate(r));
      expect(setPayloads.find((p) => p.lastError)?.lastError.code).toBe("INVALID_BRANCH");
      expect(setPayloads).toContainEqual({ status: "blocked" });
      expect(setPayloads).not.toContainEqual({ status: "ready" });
      if (hasTaskRun) expect(setPayloads.find((p) => "blockedReason" in p)).toMatchObject({ status: "failed" });
      expect(setPayloads.find((p) => p.summary)?.summary).toMatchObject({ modelStarted: false, retryable: false });
    });

    it("never marks a no-commit run done or in review", async () => {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      const SID = "44444444-4444-4444-8444-444444444444";
      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: SID,
        userId: "user-1",
        status: "running",
        workItemId: "wi-1",
        agentType: "codex",
      });
      (db.query.taskRuns.findFirst as any) = vi.fn(() =>
        Promise.resolve({ id: "tr-1", workItemId: "wi-1" }),
      );
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          return { where: () => Promise.resolve() };
        },
      }));
      const recordPullRequest = vi.spyOn(relay as any, "recordPullRequest");

      daemonWs.receive({
        type: "session_status",
        sessionId: SID,
        status: "error",
        summary: {
          code: "NO_COMMITS",
          error: "agent finished without committing any changes",
          branch: "bob/abcd1234/hypothesis",
        },
      } as any);
      await new Promise((r) => setImmediate(r));

      const convUpdate = setPayloads.find((p) => p.lastError);
      expect(convUpdate?.status).toBe("error");
      expect(convUpdate?.lastError?.code).toBe("NO_COMMITS");
      const taskUpdate = setPayloads.find((p) => "blockedReason" in p);
      expect(taskUpdate).toMatchObject({
        status: "failed",
        blockedReason: "agent finished without committing any changes",
      });
      expect(taskUpdate).not.toHaveProperty("pullRequestId");
      // The work item returns to ready for another attempt, never in_review.
      expect(setPayloads).toContainEqual({ status: "ready" });
      expect(setPayloads.map((p) => p.status)).not.toContain("in_review");
      expect(setPayloads.map((p) => p.status)).not.toContain("completed");
      expect(recordPullRequest).not.toHaveBeenCalled();
    });
  });

  describe("session_claimed (runner adoption bridge)", () => {
    const SID = "55555555-5555-4555-8555-555555555555";

    async function connectDaemon(): Promise<FakeWs> {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      return daemonWs;
    }

    beforeEach(() => {
      // Restore default chains earlier suites may have replaced.
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
          where: () => ({
            limit: () => Promise.resolve([]),
            for: () => Promise.resolve([{ status: "pending" }]),
          }),
        }),
      }));
      (db.insert as any).mockImplementation(() => ({
        values: () => {
          const p: any = Promise.resolve();
          p.onConflictDoUpdate = () => Promise.resolve();
          p.onConflictDoNothing = () => {
            const q: any = Promise.resolve();
            q.returning = () => Promise.resolve([]);
            return q;
          };
          return p;
        },
      }));
    });

    it("promotes a claimed pending session to starting and syncs task_run/work_item", async () => {
      const daemonWs = await connectDaemon();

      // 1st findFirst: ownership check. 2nd: agent_runs bridge session lookup —
      // return undefined to skip the bridge (tenant resolution is out of scope).
      (db.query.chatConversations.findFirst as any)
        .mockResolvedValueOnce({ id: SID })
        .mockResolvedValueOnce(undefined);
      (db.query.taskRuns.findFirst as any) = vi.fn(() =>
        Promise.resolve({ id: "tr-1", workItemId: "wi-1" }),
      );

      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          const whereResult: any = Promise.resolve();
          whereResult.returning = vi.fn(() => Promise.resolve([{ newNextSeq: 2 }]));
          return { where: () => whereResult };
        },
      }));

      daemonWs.receive({ type: "session_claimed", sessionId: SID } as any);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // Single-writer wrote pending → starting on the session
      expect(setPayloads.some((p) => p.status === "starting")).toBe(true);
      // task_run promoted to running, work_item to in_progress
      expect(setPayloads.some((p) => p.status === "running")).toBe(true);
      expect(setPayloads.some((p) => p.status === "in_progress")).toBe(true);
    });

    it("ignores a session_claimed for a session the daemon's user does not own", async () => {
      const daemonWs = await connectDaemon();

      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce(undefined);

      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          return { where: () => Promise.resolve() };
        },
      }));

      daemonWs.receive({ type: "session_claimed", sessionId: SID } as any);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      expect(setPayloads).toHaveLength(0);
    });
  });

  describe("blocked status (needs-you push intent)", () => {
    const SID = "66666666-6666-4666-8666-666666666666";

    async function connectDaemon(): Promise<FakeWs> {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      return daemonWs;
    }

    beforeEach(() => {
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
          where: () => ({
            limit: () => Promise.resolve([]),
            for: () => Promise.resolve([{ status: "running" }]),
          }),
        }),
      }));
      (db.update as any).mockImplementation(() => ({
        set: () => {
          const whereResult: any = Promise.resolve();
          whereResult.returning = vi.fn(() => Promise.resolve([{ newNextSeq: 2 }]));
          return { where: () => whereResult };
        },
      }));
    });

    async function sendBlocked(summary: Record<string, unknown>) {
      const daemonWs = await connectDaemon();

      (db.query.chatConversations.findFirst as any).mockResolvedValueOnce({
        id: SID,
        userId: "user-1",
        status: "running",
        title: "Fix login",
        workItemId: "wi-1",
        workItemIdentifierSnapshot: null,
        agentType: "claude",
        sessionType: "execution",
      });

      const insertedValues: any[] = [];
      (db.insert as any).mockImplementation(() => ({
        values: (payload: any) => {
          insertedValues.push(payload);
          const p: any = Promise.resolve();
          p.onConflictDoUpdate = () => Promise.resolve();
          p.onConflictDoNothing = () => {
            const q: any = Promise.resolve();
            q.returning = () => Promise.resolve([]);
            return q;
          };
          return p;
        },
      }));

      daemonWs.receive({
        type: "session_status",
        sessionId: SID,
        status: "blocked",
        summary,
      } as any);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      return insertedValues;
    }

    it("records a high-priority approval push intent naming the tool", async () => {
      const inserted = await sendBlocked({ toolName: "Bash", requestId: "perm-1" });

      const outboxRow = inserted.find((v) => v?.transition === "blocked");
      expect(outboxRow).toBeDefined();
      expect(outboxRow.userId).toBe("user-1");
      expect(outboxRow.payload.title).toContain("needs you");
      expect(outboxRow.payload.body).toBe("Approval requested: Bash");
      expect(outboxRow.payload.priority).toBe("high");
      expect(outboxRow.payload.data.requestId).toBe("perm-1");
      // deep-link payload carries the sessionId so the tap never dead-ends
      expect(outboxRow.payload.data.sessionId).toBe(SID);
    });

    it("uses the re-auth copy when the daemon reports an auth wedge", async () => {
      const inserted = await sendBlocked({ reason: "re-auth" });

      const outboxRow = inserted.find((v) => v?.transition === "blocked");
      expect(outboxRow).toBeDefined();
      expect(outboxRow.payload.body).toContain("re-auth");
    });
  });

  describe("envelope protocol (send-seq)", () => {
    const SID = "44444444-4444-4444-8444-444444444444";

    // vi.clearAllMocks() clears calls but NOT implementations installed by
    // earlier tests via mockImplementation — restore the default chains this
    // suite depends on so test order can't poison the tx path.
    beforeEach(() => {
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
          where: () => ({
            limit: () => Promise.resolve([]),
            for: () => Promise.resolve([{ status: "running" }]),
          }),
        }),
      }));
      (db.update as any).mockImplementation(() => ({
        set: () => {
          const whereResult: any = Promise.resolve();
          whereResult.returning = vi.fn(() => Promise.resolve([{ newNextSeq: 2 }]));
          return { where: () => whereResult };
        },
      }));
      (db.insert as any).mockImplementation(() => ({
        values: () => {
          const result: any = Promise.resolve();
          result.onConflictDoUpdate = () => Promise.resolve();
          result.onConflictDoNothing = () => Promise.resolve();
          return result;
        },
      }));
    });

    async function connectDaemon(): Promise<FakeWs> {
      const daemonWs = new FakeWs();
      relay.handleConnection(daemonWs as any);
      daemonWs.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));
      return daemonWs;
    }

    it("persists an enveloped event transactionally, then acks", async () => {
      const daemonWs = await connectDaemon();
      const inserted: any[] = [];
      (db.insert as any).mockImplementation(() => ({
        values: (v: any) => {
          inserted.push(v);
          return Promise.resolve();
        },
      }));
      (db.query.chatConversations.findFirst as any).mockResolvedValue({
        id: SID,
        userId: "user-1",
        status: "running",
      });

      daemonWs.receive({
        type: "session_event",
        sessionId: SID,
        eventType: "output_chunk",
        direction: "agent",
        payload: { data: "hello" },
        sendSeq: 7,
      } as any);
      await new Promise((r) => setImmediate(r));

      // Persisted synchronously in the tx (NOT via the batched writer)…
      expect(inserted).toHaveLength(1);
      expect(inserted[0].sendSeq).toBe(7);
      expect(persistedEvents).toHaveLength(0);
      // …and acked after commit.
      const acks = daemonWs.sentOfType("event_ack");
      expect(acks).toHaveLength(1);
      expect((acks[0] as any).sendSeq).toBe(7);
      // The transaction wrapper was actually used.
      expect((db as any).transaction).toHaveBeenCalled();
    });

    it("does not acknowledge a duplicate envelope belonging to another principal", async () => {
      const daemonWs = await connectDaemon();
      (db.select as any).mockImplementation(() => ({ from: () => ({
        where: () => ({ limit: () => Promise.resolve([{ id: "foreign-event" }]) }),
        leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
      }) }));
      (db.update as any).mockImplementation(() => ({ set: () => ({ where: () => ({ returning: async () => [] }) }) }));
      daemonWs.receive({ type: "session_event", sessionId: SID, eventType: "output_chunk", direction: "agent", payload: { data: "retry" }, sendSeq: 7 } as any);
      await new Promise((r) => setImmediate(r));
      expect(daemonWs.sentOfType("event_ack")).toHaveLength(0);
      expect(daemonWs.sentOfType("error")).toContainEqual(expect.objectContaining({ code: "ACCESS_DENIED" }));
    });

    it("acks a redelivered send-seq without inserting a second row", async () => {
      const daemonWs = await connectDaemon();
      // Dup check finds an existing row for (sessionId, sendSeq).
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          where: () => ({ limit: () => Promise.resolve([{ id: "existing" }]) }),
          leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: "existing" }]) }) }),
        }),
      }));
      const inserted: any[] = [];
      (db.insert as any).mockImplementation(() => ({
        values: (v: any) => {
          inserted.push(v);
          return Promise.resolve();
        },
      }));

      daemonWs.receive({
        type: "session_event",
        sessionId: SID,
        eventType: "output_chunk",
        direction: "agent",
        payload: { data: "again" },
        sendSeq: 7,
      } as any);
      await new Promise((r) => setImmediate(r));

      expect(inserted).toHaveLength(0);
      const acks = daemonWs.sentOfType("event_ack");
      expect(acks).toHaveLength(1);
      expect((acks[0] as any).sendSeq).toBe(7);
    });

    it("persists session_status as a durable status_change event and applies side effects once", async () => {
      const daemonWs = await connectDaemon();
      const inserted: any[] = [];
      (db.insert as any).mockImplementation(() => ({
        values: (v: any) => {
          inserted.push(v);
          // Support the enqueueTransition onConflict chain (applySessionStatus
          // now runs before the ack, so its terminal push must not throw).
          const p: any = Promise.resolve();
          p.onConflictDoNothing = vi.fn(() => Promise.resolve());
          p.onConflictDoUpdate = vi.fn(() => Promise.resolve());
          return p;
        },
      }));
      (db.query.chatConversations.findFirst as any).mockResolvedValue({
        id: SID,
        userId: "user-1",
        status: "running",
        workItemId: null,
        agentType: "claude",
      });
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          const whereResult: any = Promise.resolve();
          whereResult.returning = vi.fn(() => Promise.resolve([{ newNextSeq: 2 }]));
          return { where: () => whereResult };
        },
      }));

      daemonWs.receive({
        type: "session_status",
        sessionId: SID,
        status: "completed",
        sendSeq: 3,
      } as any);
      await new Promise((r) => setImmediate(r));

      // The transition itself became a durable event row.
      const statusRow = inserted.find((v) => v.eventType === "status_change");
      expect(statusRow).toBeDefined();
      expect(statusRow.sendSeq).toBe(3);
      expect(statusRow.payload.status).toBe("completed");
      // Acked.
      expect(daemonWs.sentOfType("event_ack")).toHaveLength(1);
      // Side effects ran (status column written).
      expect(setPayloads.some((p) => p.status === "completed")).toBe(true);
    });

    it("re-applies a redelivered session_status idempotently (acked, no duplicate side effects)", async () => {
      // A redelivered (duplicate) frame must still be acked AND re-run
      // applySessionStatus — the ack now certifies persisted+applied, and
      // re-application is a no-op because the single writer sees the state
      // already set. The old early-return-on-duplicate permanently lost the
      // transition if a crash landed between persist and apply.
      const daemonWs = await connectDaemon();
      // Duplicate on the send-seq dup check; single-writer lock reports the
      // session is ALREADY completed (so re-apply is a same-state no-op).
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          where: () => ({
            limit: () => Promise.resolve([{ id: "existing" }]),
            for: () => Promise.resolve([{ status: "completed" }]),
          }),
          leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([{ id: "existing" }]) }) }),
        }),
      }));
      (db.query.chatConversations.findFirst as any).mockResolvedValue({
        id: SID,
        userId: "user-1",
        status: "completed",
        workItemId: null,
        agentType: "claude",
      });
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (payload: any) => {
          setPayloads.push(payload);
          const whereResult: any = Promise.resolve();
          whereResult.returning = vi.fn(() => Promise.resolve([{ newNextSeq: 2 }]));
          return { where: () => whereResult };
        },
      }));
      // Capture outbox inserts to prove the owed push is (re-)issued.
      const inserted: any[] = [];
      (db.insert as any).mockImplementation(() => ({
        values: (v: any) => {
          inserted.push(v);
          const p: any = Promise.resolve();
          p.onConflictDoNothing = vi.fn(() => Promise.resolve());
          p.onConflictDoUpdate = vi.fn(() => Promise.resolve());
          return p;
        },
      }));

      daemonWs.receive({
        type: "session_status",
        sessionId: SID,
        status: "completed",
        sendSeq: 3,
      } as any);
      await new Promise((r) => setImmediate(r));

      // Still acked (redelivery must not stall the runner).
      expect(daemonWs.sentOfType("event_ack")).toHaveLength(1);
      // The owed terminal push intent IS re-issued (idempotent via the outbox
      // occurrence key) — this closes the crash-between-commit-and-enqueue
      // window that would otherwise permanently drop the push.
      expect(inserted.some((v) => v.transition === "completed")).toBe(true);
      // But the non-idempotent activity row is NOT re-inserted on a redelivery.
      expect(inserted.some((v) => v.type === "status_changed")).toBe(false);
    });

    it("relays a browser approve to the daemon as an approval event and acks it", async () => {
      const daemonWs = await connectDaemon();
      const browserWs = new FakeWs();
      relay.handleConnection(browserWs as any);
      browserWs.receive({
        type: "hello",
        clientId: "c1",
        deviceType: "web",
        token: "good-browser",
      });
      await new Promise((r) => setImmediate(r));

      // Session ownership lookup: owned by user-1, workspace ws-1.
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({
            where: () => ({
              limit: () =>
                Promise.resolve([{ sessionUserId: "user-1", workspaceId: "ws-1" }]),
            }),
          }),
          where: () => ({ limit: () => Promise.resolve([]) }),
        }),
      }));

      browserWs.receive({
        type: "approve",
        sessionId: SID,
        requestId: "req-9",
        decision: "allow",
        clientInputId: "ci-1",
      } as any);
      await new Promise((r) => setImmediate(r));

      const forwarded = daemonWs
        .sentOfType("event")
        .find((m: any) => m.eventType === "approval") as any;
      expect(forwarded).toBeDefined();
      expect(forwarded.payload.requestId).toBe("req-9");
      expect(forwarded.payload.decision).toBe("allow");

      const acks = browserWs.sentOfType("input_ack") as any[];
      expect(acks.some((a) => a.clientInputId === "ci-1")).toBe(true);
    });

    it("legacy events without sendSeq keep the batched-writer path", async () => {
      const daemonWs = await connectDaemon();
      (db.query.chatConversations.findFirst as any).mockResolvedValue({
        id: SID,
        userId: "user-1",
        status: "running",
      });

      daemonWs.receive({
        type: "session_event",
        sessionId: SID,
        eventType: "output_chunk",
        direction: "agent",
        payload: { data: "legacy" },
      });
      await new Promise((r) => setImmediate(r));

      expect(persistedEvents).toHaveLength(1);
      expect(daemonWs.sentOfType("event_ack")).toHaveLength(0);
    });
  });

  describe("lease sweep + single-writer state (trust model)", () => {
    const SID = "66666666-6666-4666-8666-666666666666";

    beforeEach(() => {
      // Defaults: no leases expired, single-writer lock sees a running session.
      (db.query.runnerLeases.findMany as any).mockResolvedValue([]);
      (db.query.gatewayConfig.findFirst as any).mockResolvedValue(null);
      // Restore the conflict-aware insert chain (earlier suites may have
      // installed a plain values() implementation).
      (db.insert as any).mockImplementation(() => ({
        values: () => {
          const p: any = Promise.resolve();
          p.onConflictDoUpdate = vi.fn(() => Promise.resolve());
          p.onConflictDoNothing = vi.fn(() => {
            const q: any = Promise.resolve();
            q.returning = vi.fn(() => Promise.resolve([]));
            return q;
          });
          return p;
        },
      }));
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({ where: () => Promise.resolve([]) }),
          where: () => ({
            limit: () => Promise.resolve([]),
            for: () => Promise.resolve([{ status: "running" }]),
          }),
        }),
      }));
      (db.update as any).mockImplementation(() => ({
        set: () => {
          const whereResult: any = Promise.resolve();
          whereResult.returning = vi.fn(() => Promise.resolve([{ newNextSeq: 2 }]));
          whereResult.catch = Promise.prototype.catch.bind(whereResult);
          return { where: () => whereResult };
        },
      }));
    });

    it("CRITICAL regression: a silent run on a healthy host is NEVER timed out to failed", async () => {
      // The old 35-minute inactivity sweep is gone. With no expired lease,
      // the sweep must not touch any session — no matter how long a run has
      // been quiet (a 40-minute compile inside a tool call is healthy).
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (p: any) => {
          setPayloads.push(p);
          return { where: () => Promise.resolve() };
        },
      }));

      await (relay as any).sweepExpiredLeases();

      expect(setPayloads.some((p) => p.status === "failed")).toBe(false);
      expect(setPayloads.some((p) => p.status)).toBe(false);
    });

    it("CRITICAL regression: an expired lease produces host_unknown, never failed", async () => {
      (db.query.runnerLeases.findMany as any).mockResolvedValue([
        { workspaceId: "ws-2", hostId: "hetzner-bob", lastHeartbeatAt: "old" },
      ]);
      // Session lookup for the workspace returns one active session; the
      // FOR UPDATE lock sees it running.
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({
            where: () =>
              Promise.resolve([
                { id: SID, userId: "user-1", workItemId: null, agentType: "claude" },
              ]),
          }),
          where: () => ({
            limit: () => Promise.resolve([]),
            for: () => Promise.resolve([{ status: "running" }]),
          }),
        }),
      }));
      const setPayloads: any[] = [];
      (db.update as any).mockImplementation(() => ({
        set: (p: any) => {
          setPayloads.push(p);
          return { where: () => Promise.resolve() };
        },
      }));

      await (relay as any).sweepExpiredLeases();

      expect(setPayloads.some((p) => p.status === "host_unknown")).toBe(true);
      expect(setPayloads.some((p) => p.status === "failed")).toBe(false);
      // host_unknown is not terminal: no completedAt stamp.
      expect(setPayloads.find((p) => p.status === "host_unknown")?.completedAt).toBeUndefined();
    });

    it("precedence: host_unknown never downgrades a terminal state", async () => {
      const result = await withLockedStatus("completed", () =>
        (relay as any).deriveAndWriteState(SID, "host_unknown"),
      );
      expect(result.applied).toBe(false);
      expect(result.previous).toBe("completed");
    });

    it("precedence: a late completed overwrites host_unknown and is flagged corrective", async () => {
      const result = await withLockedStatus("host_unknown", () =>
        (relay as any).deriveAndWriteState(SID, "completed"),
      );
      expect(result.applied).toBe(true);
      expect(result.corrective).toBe(true);
    });

    it("precedence: normal transitions apply without the corrective flag", async () => {
      const result = await withLockedStatus("running", () =>
        (relay as any).deriveAndWriteState(SID, "blocked"),
      );
      expect(result.applied).toBe(true);
      expect(result.corrective).toBe(false);
    });

    it("durable stopping survives replayed running and lease expiry until confirmed terminal", async () => {
      for(const incoming of ["starting", "running", "host_unknown"]) {
        const result=await withLockedStatus("stopping",()=> (relay as any).deriveAndWriteState(SID,incoming));
        expect(result.applied).toBe(false);
      }
      const terminal=await withLockedStatus("stopping",()=> (relay as any).deriveAndWriteState(SID,"interrupted"));
      expect(terminal.applied).toBe(true);
    });

    it("guard: onlyIfPrevIn rejects transitions from unlisted states", async () => {
      const result = await withLockedStatus("completed", () =>
        (relay as any).deriveAndWriteState(SID, "stopping", undefined, [
          "running",
          "starting",
        ]),
      );
      expect(result.applied).toBe(false);
    });

    async function withLockedStatus(
      status: string,
      fn: () => Promise<{ applied: boolean; previous: string | null; corrective: boolean }>,
    ): Promise<{ applied: boolean; previous: string | null; corrective: boolean }> {
      (db.select as any).mockImplementation(() => ({
        from: () => ({
          leftJoin: () => ({ where: () => ({ limit: () => Promise.resolve([]) }) }),
          where: () => ({
            limit: () => Promise.resolve([]),
            for: () => Promise.resolve([{ status }]),
          }),
        }),
      }));
      return fn();
    }
  });

  describe("cleanup on close", () => {
    it("removes daemon from map when connection closes", async () => {
      const daemon = new FakeWs();
      relay.handleConnection(daemon as any);
      daemon.receive({
        type: "hello",
        clientId: "d1",
        deviceType: "daemon",
        token: "good-daemon",
        workspaceId: "ws-1",
      });
      await new Promise((r) => setImmediate(r));

      expect(relay.getStats().daemonCount).toBe(1);

      daemon.close();
      await new Promise((r) => setImmediate(r));

      expect(relay.getStats().daemonCount).toBe(0);
    });
  });
});
