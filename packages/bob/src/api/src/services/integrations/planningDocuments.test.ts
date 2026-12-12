import { expect, it, vi } from "vitest";
import { runDocuments } from "./planningDocuments.js";

const doc = {
  id: "d",
  workspaceId: "remote",
  title: "Offline",
  kind: "idea",
  planningStage: "draft",
  visibility: "workspace",
  ownerUserId: null,
  headRevisionId: "r1",
  version: 2,
  archived: false,
  canEdit: true,
};
const base = { workspaceId: "bob", documentId: "d", idempotencyKey: "once" };
function setup(responses: unknown[], canWrite = true) {
  const send = vi.fn(async (_url: string, _init: RequestInit) => {
    const value = responses.shift();
    return value instanceof Response ? value : Response.json(value);
  });
  responses.unshift({ data: { organization: { id: "remote" } } });
  return {
    apiUrl: "https://tasks.example/graphql",
    apiKey: "secret",
    canWrite,
    projects: [{ id: "local", name: "App", linearProjectId: "project" }],
    issues: async () => [],
    send,
  };
}

it("maps projects and credentials and hides private and foreign documents", async () => {
  const item = { ...doc, projectId: "project" };
  const config = setup([
    { enabled: true },
    {
      items: [
        item,
        { ...item, visibility: "restricted" },
        { ...item, location: { kind: "personal" } },
        { ...item, workspaceId: "other" },
        { ...item, projectId: "elsewhere" },
      ],
      nextCursor: "next",
    },
  ]);
  const result = await runDocuments(config, {
    workspaceId: "bob",
    op: "list",
    projectId: "local",
    kind: "idea",
    search: "a & b",
  });
  expect(result).toMatchObject({
    type: "library",
    items: [{ id: "d", projectId: "local" }],
    nextCursor: "next",
  });
  expect(config.send.mock.calls[0]?.[1]).toMatchObject({
    redirect: "error",
    headers: { Authorization: "secret" },
  });
  const call = config.send.mock.calls[2];
  if (!call) throw new Error("Expected a KanBanger documents request");
  const [url, init] = call;
  expect(url).toContain("/api/workspaces/remote/documents?");
  expect(new URL(url).searchParams.get("projectId")).toBe("project");
  expect(new URL(url).searchParams.get("search")).toBe("a & b");
  expect(init.headers).toMatchObject({ Authorization: "Bearer secret" });
});
it("blocks viewers and unmapped projects", async () => {
  for (const writable of [false, true]) {
    const config = setup([], writable);
    await expect(
      runDocuments(config, {
        ...base,
        op: "create",
        kind: "prd",
        title: "Offline",
        planningStage: "draft",
        ownerUserId: null,
        projectId: "other",
        content: { text: "body", mediaType: "text/markdown" },
      }),
    ).rejects.toThrow();
    expect(config.send.mock.calls.some(([url]) => url.includes("/documents"))).toBe(false);
  }
});
it("never reads restricted comments", async () => {
  const config = setup([{ ...doc, visibility: "restricted" }]);
  await expect(runDocuments(config, { ...base, op: "comments" })).rejects.toThrow();
  expect(config.send).toHaveBeenCalledTimes(2);
});
it("passes the original version, parent and retry key, and redacts conflicts", async () => {
  const config = setup([doc, new Response("secret", { status: 409 })]);
  const content = { text: "body", mediaType: "text/plain" } as const;
  await expect(
    runDocuments(config, {
      ...base,
      op: "append",
      content,
      expectedVersion: 1,
      parentRevisionId: "old",
    }),
  ).rejects.toThrow(/changed/);
  expect(JSON.parse(String(config.send.mock.calls[2]?.[1].body))).toEqual({
    content,
    expectedVersion: 1,
    parentRevisionId: "old",
    idempotencyKey: "once",
  });
});
it("pins both revisions when shaping a SHIP from an idea", async () => {
  const config = setup([doc, { ...doc, id: "idea" }, {}]);
  await runDocuments(config, {
    ...base,
    op: "link",
    revisionId: "r1",
    target: { kind: "document", id: "idea", revision: "old" },
  });
  expect(JSON.parse(String(config.send.mock.calls[3]?.[1].body))).toMatchObject({
    predicate: "references",
    source: { workspaceId: "remote", id: "d", revision: "r1" },
    target: { workspaceId: "remote", id: "idea", revision: "old" },
  });
});
it("uses the mapped project and never forwards extra create properties", async () => {
  const config = setup([{ ...doc, projectId: "project" }]);
  const input = {
    op: "create",
    workspaceId: "bob",
    title: " Offline ",
    kind: "idea",
    ownerUserId: null,
    planningStage: "draft",
    projectId: "local",
    content: { mediaType: "text/markdown", text: "On the train" },
    idempotencyKey: "k",
    url: "https://elsewhere.example",
    visibility: "restricted",
  } as const;
  await expect(runDocuments(config, input)).resolves.toMatchObject({
    documentId: "d",
    revisionId: "r1",
  });
  const call = config.send.mock.calls[1];
  if (!call) throw new Error("Expected a KanBanger documents request");
  const [url, init] = call;
  expect(url).toBe("https://tasks.example/api/workspaces/remote/documents");
  expect(JSON.parse(String(init.body))).toEqual({
    projectId: "project",
    visibility: "workspace",
    title: "Offline",
    kind: "idea",
    planningStage: "draft",
    ownerUserId: null,
    idempotencyKey: "k",
    content: input.content,
  });
});
it("rejects private link targets, traversal and mismatched revision parents", async () => {
  const config = setup([doc, { ...doc, id: "private", visibility: "restricted" }]);
  await expect(
    runDocuments(config, {
      ...base,
      op: "link",
      revisionId: "r1",
      target: { kind: "document", id: "private", revision: "secret" },
    }),
  ).rejects.toThrow();
  expect(config.send.mock.calls.some(([url]) => url.includes("/relations"))).toBe(false);
  const traversal = setup([]);
  await expect(
    runDocuments(traversal, { ...base, op: "read", documentId: ".." }),
  ).rejects.toThrow();
  expect(traversal.send).toHaveBeenCalledTimes(1);
  const revision = setup([doc, { workspaceId: "remote", documentId: "another", id: "r1" }]);
  await expect(runDocuments(revision, { ...base, op: "read" })).rejects.toThrow();
});
it("requires editor rights for content and metadata", async () => {
  const config = setup([{ ...doc, canEdit: false }]);
  await expect(
    runDocuments(config, {
      ...base,
      op: "update",
      expectedVersion: 2,
      title: "Ready",
      kind: "ship",
      planningStage: "ready",
      ownerUserId: null,
    }),
  ).rejects.toThrow(/read only/);
  expect(config.send).toHaveBeenCalledTimes(2);
});
it("restores through a versioned new revision", async () => {
  const config = setup([doc, { id: "r3" }]);
  expect(
    await runDocuments(config, {
      ...base,
      op: "restore",
      expectedVersion: 2,
      parentRevisionId: "r1",
      sourceRevisionId: "original",
    }),
  ).toMatchObject({ revisionId: "r3" });
  expect(config.send.mock.calls[2]?.[0]).toContain("/documents/d/revisions/restore");
  expect(JSON.parse(String(config.send.mock.calls[2]?.[1].body))).toEqual({
    expectedVersion: 2,
    parentRevisionId: "r1",
    sourceRevisionId: "original",
    idempotencyKey: "once",
  });
});
it("only links work items resolved by the Bob workspace", async () => {
  const config = setup([doc, {}]);
  const issues = vi.fn(async () => [{ id: "local", name: "APP-2", externalId: "upstream" }]);
  await runDocuments(
    { ...config, issues },
    { ...base, op: "link", revisionId: "r1", target: { kind: "work_item", id: "local" } },
  );
  expect(issues).toHaveBeenCalledWith({ id: "local" });
  expect(JSON.parse(String(config.send.mock.calls[2]?.[1].body)).target).toEqual({
    authority: "workgraph",
    workspaceId: "remote",
    kind: "work_item",
    id: "upstream",
  });
});
it("does not enable KanBanger references automatically", async () => {
  const config = setup([{ enabled: false }]);
  await expect(runDocuments(config, { op: "list", workspaceId: "bob" })).rejects.toThrow(
    /Enable references/,
  );
  expect(config.send.mock.calls[1]?.[1].method).toBe("GET");
});
