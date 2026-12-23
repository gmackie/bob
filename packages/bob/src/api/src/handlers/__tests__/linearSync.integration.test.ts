import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { eq } from "@bob/db";
import type { PgliteDbHandle } from "@bob/db/client-pglite";
import { makePgliteDb } from "@bob/db/client-pglite";
import {
  projects,
  tenantMembers,
  tenants,
  user,
  workItems,
  workspaceIntegrations,
  workspaceMembers,
  workspaces,
} from "@bob/db/schema";

import { syncAllLinearIntegrations, syncLinearProjects } from "../linearSetup.js";

const WS = "11111111-1111-4111-8111-111111111111";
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
            variables: { first: number; after?: string | null };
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
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data }));
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;

    handle = await makePgliteDb({ dataDir: ":memory:" });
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
});
