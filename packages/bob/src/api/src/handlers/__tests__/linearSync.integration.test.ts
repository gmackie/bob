import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { eq } from "@bob/db";
import type { PgliteDbHandle } from "@bob/db/client-pglite";
import { makePgliteDb } from "@bob/db/client-pglite";
import {
  projects,
  tenantMembers,
  tenants,
  user,
  webhookDeliveries,
  workItems,
  workspaceIntegrations,
  workspaceMembers,
  workspaces,
} from "@bob/db/schema";

const client = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("@bob/db/client", () => ({
  get db() {
    return client.db;
  },
}));

const { syncAllLinearIntegrations, syncLinearProjects } = await import("../linearSetup.js");
const { findIntegrationBySignature } = await import("../../services/webhooks/linearIntegration.js");
const { processLinearWebhook } = await import("../../services/webhooks/processLinearWebhook.js");

const WS = "11111111-1111-4111-8111-111111111111";
const SECRET = "test-signing-secret";
const uuid = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`;

interface FakeIssue {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority: number;
  labelIds: string[];
  state: { name: string; type: string };
  project: { id: string } | null;
}

const issue = (n: number, type: string, projectId = "p0"): FakeIssue => ({
  id: uuid(n),
  identifier: `GMA-${n}`,
  title: `Issue ${n}`,
  description: null,
  url: `https://tracker.test/GMA-${n}`,
  priority: 0,
  labelIds: [],
  state: { name: type, type },
  project: { id: projectId },
});

describe("tracker sync", () => {
  let handle: PgliteDbHandle;
  let server: Server;
  let requests = 0;
  let down = false;
  let trackerProjects: { id: string; name: string }[] = [];
  let issues: FakeIssue[] = [];
  let trackerComments: { id: string; body: string; createdAt: string }[] = [];
  let onIssuePage: (() => Promise<void>) | undefined;
  const db = () => handle.db as never;
  const sync = (opts?: { budgetMs?: number }) =>
    syncLinearProjects({ db: db(), userId: "user-1" }, { workspaceId: WS }, opts);

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        void (async () => {
          requests++;
          if (down) {
            res.writeHead(401, { "content-type": "application/json" });
            return res.end(JSON.stringify({ errors: [{ message: "tracker is down" }] }));
          }
          const { query, variables } = JSON.parse(body) as {
            query: string;
            variables: { first: number; after?: string | null; id?: string };
          };
          const paged = (all: unknown[]) => {
            const from = Number(variables.after ?? 0);
            const to = from + variables.first;
            return {
              nodes: all.slice(from, to),
              pageInfo: { hasNextPage: to < all.length, endCursor: String(to) },
            };
          };
          let data: unknown = { issueLabels: { nodes: [], pageInfo: { hasNextPage: false } } };
          if (query.includes("BobSyncProjects")) data = { projects: paged(trackerProjects) };
          if (query.includes("BobSyncIssues")) {
            data = { issues: paged(issues) };
            await onIssuePage?.();
          }
          if (query.includes("query BobSyncIssue(")) {
            const found = issues.find((i) => i.id === variables.id);
            const project = trackerProjects.find((p) => p.id === found?.project?.id) ?? null;
            data = {
              issue: found
                ? { ...found, project, labels: { nodes: found.labelIds.map((id) => ({ id, name: id })) } }
                : null,
            };
          }
          if (query.includes("BobSyncComments")) {
            data = { issue: { comments: paged(trackerComments) } };
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data }));
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;

    handle = await makePgliteDb({ dataDir: ":memory:" });
    client.db = handle.db;
    await handle.db.insert(user).values({ id: "user-1", name: "Owner", email: "o@example.com" });
    const [tenant] = await handle.db
      .insert(tenants)
      .values({ name: "Personal", slug: "personal" })
      .returning();
    if (!tenant) throw new Error("Tenant fixture was not created");
    await handle.db
      .insert(tenantMembers)
      .values({ tenantId: tenant.id, userId: "user-1", role: "owner" });
    await handle.db.insert(workspaces).values({
      id: WS,
      ownerUserId: "user-1",
      tenantId: tenant.id,
      name: "Bob",
      slug: "bob",
    });
    await handle.db
      .insert(workspaceMembers)
      .values({ workspaceId: WS, userId: "user-1", role: "owner" });
    await handle.db.insert(workspaceIntegrations).values({
      workspaceId: WS,
      provider: "linear",
      enabled: true,
      apiKey: "lin_api_test",
      linearApiUrl: url,
      webhookSigningSecret: SECRET,
      lastSyncResult: "error: error code: 1101",
    });
  });

  afterAll(async () => {
    await handle.close();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    await handle.db.delete(workItems);
    await handle.db.delete(projects);
    requests = 0;
    down = false;
    trackerProjects = [{ id: "p0", name: "Zero" }];
    issues = [];
    trackerComments = [];
    onIssuePage = undefined;
  });

  const statuses = async () =>
    Object.fromEntries(
      (await handle.db.select().from(workItems)).map((w) => [w.externalId, w.status]),
    );
  const seed = (externalId: string, status: string) =>
    handle.db.insert(workItems).values({
      ownerUserId: "user-1",
      workspaceId: WS,
      kind: "task",
      title: "Seeded",
      status,
      externalId,
      externalProvider: "linear",
      queueSortOrder: 40,
    });

  it("reads every project and issue without a request per issue", async () => {
    trackerProjects = Array.from({ length: 127 }, (_, i) => ({ id: `p${i}`, name: `Project ${i}` }));
    issues = Array.from({ length: 450 }, (_, i) => issue(i + 1, "unstarted", "p126"));

    const result = await sync();

    expect(result).toMatchObject({ projectsCreated: 127, issuesImported: 450 });
    // 2 project pages + 1 label lookup + 5 issue pages.
    expect(requests).toBe(8);
    const [integration] = await handle.db.select().from(workspaceIntegrations);
    expect(integration?.lastSyncedAt).toBeTruthy();
    expect(integration?.lastSyncResult).toContain("450 issues imported");

    expect(await sync()).toMatchObject({ projectsExisting: 127, issuesImported: 0, issuesUpdated: 0 });
  });

  it("never imports someone else's started issue as a claim Bob holds", async () => {
    issues = [
      issue(1, "started"),
      issue(2, "unstarted"),
      issue(3, "backlog"),
      issue(4, "completed"),
      issue(5, "canceled"),
    ];
    await sync();
    expect(await statuses()).toEqual({
      [uuid(1)]: "backlog",
      [uuid(2)]: "todo",
      [uuid(3)]: "backlog",
    });
  });

  it("mirrors closure onto rows keyed by UUID or by identifier, and keeps done items done", async () => {
    await seed(uuid(1), "todo");
    await seed("GMA-2", "in_progress");
    await seed(uuid(3), "done");
    issues = [issue(1, "completed"), issue(2, "completed"), issue(3, "completed")];
    expect(await sync()).toMatchObject({ issuesImported: 0, issuesUpdated: 2 });
    expect(await statuses()).toEqual({ [uuid(1)]: "done", "GMA-2": "done", [uuid(3)]: "done" });
  });

  it("dequeues work someone else started, but not work a reviewer sent back to Bob", async () => {
    await seed(uuid(1), "todo");
    await seed(uuid(2), "todo");
    await handle.db
      .update(workItems)
      .set({ sourceMetadata: { changesRequested: { pending: true, commentId: "comment-1", note: "Add a test" } } })
      .where(eq(workItems.externalId, uuid(2)));
    issues = [issue(1, "started"), issue(2, "started")];

    expect(await sync()).toMatchObject({ issuesUpdated: 1 });
    expect(await statuses()).toEqual({ [uuid(1)]: "backlog", [uuid(2)]: "todo" });
    expect(await sync()).toMatchObject({ issuesUpdated: 0 });
  });

  it("tolerates two passes importing the same issues at once", async () => {
    await sync(); // create the project first, so only issue inserts race
    issues = Array.from({ length: 5 }, (_, i) => issue(i + 1, "unstarted"));
    const passes = await Promise.all([sync(), sync()]);
    expect(passes.reduce((n, r) => n + r.issuesImported, 0)).toBe(5);
    expect(Object.keys(await statuses())).toHaveLength(5);
  });

  it("stops at its time budget and says why", async () => {
    await expect(sync({ budgetMs: 0 })).rejects.toThrow("tracker sync stopped after 0s");
  });

  it("replaces a stale result with the current failure, then with success", async () => {
    const read = async () => (await handle.db.select().from(workspaceIntegrations))[0];
    await sync();
    const before = await read();
    down = true;
    await syncAllLinearIntegrations(db());
    const failed = await read();
    expect(failed?.lastSyncResult).toMatch(/^error: .*tracker is down/s);
    expect(failed?.lastSyncedAt).toBe(before?.lastSyncedAt);

    down = false;
    await syncAllLinearIntegrations(db());
    expect((await read())?.lastSyncResult).toMatch(/^0 created · 1 existing/);
  });

  it("does not write an older card over a change that arrived while it was reading", async () => {
    await seed(uuid(1), "backlog");
    issues = [issue(1, "backlog")];
    onIssuePage = async () => {
      // The card moved to Todo and its webhook landed after this page was read.
      await handle.db.update(workItems).set({ status: "todo" }).where(eq(workItems.externalId, uuid(1)));
    };
    expect(await sync()).toMatchObject({ issuesUpdated: 0 });
    expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
  });

  describe("webhook", () => {
    // Shaped like Kanbanger's payload: a projectId, no project object.
    const deliver = async (
      action: "create" | "update" | "remove",
      n: number,
      extra: Record<string, unknown> = {},
    ) => {
      const [row] = await handle.db
        .insert(webhookDeliveries)
        .values({ provider: "linear", eventType: "Issue", signatureValid: true, headers: {}, payload: {} })
        .returning();
      if (!row) throw new Error("Delivery fixture was not created");
      await processLinearWebhook(
        "Issue",
        {
          action,
          type: "Issue",
          data: {
            id: uuid(n),
            identifier: `GMA-${n}`,
            projectId: "p0",
            team: { id: "a-team-bob-was-never-told-about", key: "NEW" },
            state: { id: "s", name: "stale", type: "unstarted" },
          },
          ...extra,
        },
        row.id,
        WS,
      );
    };
    const requestChanges = (n: number) =>
      deliver("create", n, {
        type: "Comment",
        data: { id: "c1", body: "Changes requested: add a test", issueId: uuid(n) },
      });
    const moved = { updatedFrom: { stateId: "old" } };

    it("files a new issue from any team under its own project", async () => {
      issues = [issue(1, "unstarted")];
      await deliver("create", 1);
      expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
      const [project, ...others] = await handle.db.select().from(projects);
      expect(others).toEqual([]);
      expect(project).toMatchObject({ linearProjectId: "p0", name: "Zero" });
      expect((await handle.db.select().from(workItems))[0]?.projectId).toBe(project?.id);

      // The full sync agrees, and a repeated delivery adds nothing.
      await deliver("create", 1);
      expect(await sync()).toMatchObject({ projectsCreated: 0, issuesImported: 0, issuesUpdated: 0 });
    });

    it.each([
      ["backlog", "unstarted", "todo"],
      ["todo", "backlog", "backlog"],
      ["todo", "started", "backlog"],
      ["in_progress", "started", "in_progress"],
      ["in_progress", "unstarted", "in_progress"],
      ["in_progress", "completed", "done"],
      ["in_review", "canceled", "cancelled"],
    ])("applies the sync's rules: %s item, %s card → %s", async (from, card, to) => {
      await seed(uuid(1), from);
      issues = [issue(1, card)];
      await deliver("update", 1, moved);
      expect(await statuses()).toEqual({ [uuid(1)]: to });
    });

    it("updates an older item keyed by identifier instead of adding a twin", async () => {
      await seed("GMA-1", "backlog");
      issues = [issue(1, "unstarted")];
      await deliver("update", 1, moved);
      expect(await statuses()).toEqual({ "GMA-1": "todo" });
      await deliver("remove", 1);
      expect(await statuses()).toEqual({ "GMA-1": "cancelled" });
    });

    it("keeps work a reviewer sent back to Bob in the queue", async () => {
      await seed(uuid(1), "in_review");
      issues = [{ ...issue(1, "started"), state: { name: "In Progress", type: "started" } }];
      trackerComments = [
        { id: "c1", body: "Changes requested: add a test", createdAt: "2026-12-24T00:00:00Z" },
      ];
      await deliver("update", 1, moved);
      expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
      // Its card is still In Progress, and more events follow.
      await deliver("update", 1, { updatedFrom: { priority: 1 } });
      expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
    });

    it.each([
      ["backlog", "backlog", "Backlog"],
      ["backlog", "started", "In Progress"],
      ["todo", "started", "In Progress"],
      ["done", "completed", "Done"],
      ["in_review", "started", "In Review"],
      ["in_progress", "started", "In Progress"],
    ])("a change request never queues a card Bob did not hand over (%s item, %s card %s)", async (from, type, name) => {
      await seed(uuid(1), from);
      issues = [{ ...issue(1, type), state: { name, type } }];
      trackerComments = [
        { id: "c1", body: "Changes requested: add a test", createdAt: "2026-12-24T00:00:00Z" },
      ];
      await sync();
      const bySync = await statuses();
      expect(bySync[uuid(1)]).not.toBe("todo");

      await handle.db.update(workItems).set({ status: from });
      await requestChanges(1);
      expect(await statuses()).toEqual(bySync);
    });

    it.each(["comment first", "card first"])("resumes Bob's reviewed work, %s", async (order) => {
      await seed(uuid(1), "in_review");
      const comment = { id: "c1", body: "Changes requested: add a test", createdAt: "2026-12-24T00:00:00Z" };
      const inReview = { ...issue(1, "started"), state: { name: "In Review", type: "started" } };
      const sentBack = { ...issue(1, "started"), state: { name: "In Progress", type: "started" } };

      issues = [order === "comment first" ? inReview : sentBack];
      trackerComments = order === "comment first" ? [comment] : [];
      await (order === "comment first" ? requestChanges(1) : deliver("update", 1, moved));
      expect(await statuses()).toEqual({ [uuid(1)]: "in_review" });

      issues = [sentBack];
      trackerComments = [comment];
      await (order === "comment first" ? deliver("update", 1, moved) : requestChanges(1));
      expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
    });

    it.each(["webhook", "full sync"])("finds a change request at the end of a long thread (%s)", async (via) => {
      await seed(uuid(1), "in_review");
      issues = [{ ...issue(1, "started"), state: { name: "In Progress", type: "started" } }];
      const at = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 60_000).toISOString();
      trackerComments = Array.from({ length: 250 }, (_, n) => ({ id: `old-${n}`, body: "Note", createdAt: at(n) }));
      trackerComments.push({ id: "c1", body: "Changes requested: add a test", createdAt: at(250) });
      await (via === "webhook" ? requestChanges(1) : sync());
      expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
    });

    it("ignores issues the full sync ignores", async () => {
      issues = [issue(1, "completed"), { ...issue(2, "unstarted"), project: null }];
      await deliver("update", 1, moved);
      await deliver("create", 2);
      await deliver("update", 3, moved);
      expect(await statuses()).toEqual({});
    });

    it("carries over a changed title and description", async () => {
      await seed(uuid(1), "todo");
      issues = [{ ...issue(1, "unstarted"), title: "New title", description: "New text" }];
      await deliver("update", 1, { updatedFrom: { title: "Old", description: "Old" } });
      expect((await handle.db.select().from(workItems))[0]).toMatchObject({
        title: "New title",
        description: "New text",
      });
    });

    it("folds a recurring issue into the open item that already asks for it", async () => {
      issues = [issue(1, "unstarted"), { ...issue(2, "unstarted"), title: "Issue 1" }];
      await deliver("create", 1);
      await deliver("create", 2);
      expect(await statuses()).toEqual({ [uuid(1)]: "todo" });
    });

    it("records a failed read on the delivery", async () => {
      down = true;
      await expect(deliver("update", 1, moved)).rejects.toThrow("tracker is down");
      const rows = await handle.db.select().from(webhookDeliveries);
      expect(rows.some((r) => r.status === "failed")).toBe(true);
    });

    it("identifies the workspace by signature alone, and refuses everything else", async () => {
      const body = JSON.stringify({ type: "Comment", data: { id: "c1" } });
      const sign = (secret: string) => createHmac("sha256", secret).update(body).digest("hex");
      const find = (signature: string | null, raw = body) =>
        findIntegrationBySignature(db(), raw, signature);

      expect(await find(sign(SECRET))).toEqual({ workspaceId: WS });
      expect(await find(null)).toBeNull();
      expect(await find(sign("another-secret"))).toBeNull();
      expect(await find(sign(SECRET), `${body} `)).toBeNull();

      const set = (values: Partial<typeof workspaceIntegrations.$inferInsert>) =>
        handle.db.update(workspaceIntegrations).set(values);
      await set({ webhookSigningSecret: null });
      expect(await find(null)).toBeNull();
      expect(await find(sign(""))).toBeNull();
      await set({ webhookSigningSecret: SECRET, enabled: false });
      expect(await find(sign(SECRET))).toBeNull();
      await set({ enabled: true });
    });
  });
});
