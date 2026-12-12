import { expect, it, vi } from "vitest";
import type { DocumentRequest, DocumentResult } from "@gmacko/bob/contracts";
import { DocumentLibrary, libraryControls, templates } from "./document-library.js";

const document = {
  id: "idea",
  title: "Offline",
  projectId: "p",
  kind: "idea",
  planningStage: "shaping",
  ownerUserId: null,
  headRevisionId: "r1",
  version: 1,
  canEdit: true,
} as const;
const detail = {
  type: "detail",
  document,
  revisionId: "r1",
  content: { mediaType: "text/markdown", text: "On the train" },
  digest: "abc",
  canWrite: true,
} as const;
const library = {
  type: "library",
  items: [document],
  nextCursor: null,
  projects: [{ id: "p", name: "Bob" }],
  canWrite: true,
} as const;
function setup(...responses: (DocumentResult | Error)[]) {
  let key = 0;
  const call = vi.fn(async (_input: DocumentRequest) => {
    const response = responses.shift();
    if (!response || response instanceof Error) throw response ?? new Error("unexpected request");
    return response;
  });
  const model = new DocumentLibrary(
    "w",
    call,
    () => String(++key),
    () => {},
  );
  return { model, call };
}

it("captures a project idea without creating an issue and reuses the key after a timeout", async () => {
  const { model, call } = setup(
    library,
    new Error("timeout"),
    { type: "saved", documentId: "idea", revisionId: "r1" },
    detail,
  );
  await model.start("p", true);
  model.title = "Offline";
  await model.save();
  expect(model.title).toBe("Offline");
  await model.save();
  expect(call.mock.calls[1]?.[0]).toMatchObject({
    workspaceId: "w",
    op: "create",
    projectId: "p",
    kind: "idea",
    title: "Offline",
    planningStage: "draft",
  });
  expect(call.mock.calls[2]).toEqual(call.mock.calls[1]);
  expect(model.detail).toEqual(detail);
});
it("keeps a created PRD when the reference fails, retries just the link", async () => {
  const saved = { type: "saved", documentId: "prd", revisionId: "r2" } as const;
  const next = {
    ...detail,
    document: { ...document, id: "prd", headRevisionId: "r2", kind: "prd" as const },
    revisionId: "r2",
  };
  const { model, call } = setup(library, detail, saved, new Error("link failed"), next, saved);
  await model.start();
  await model.open("idea");
  model.compose("prd", detail);
  expect(model.body).toContain("Acceptance criteria");
  await model.save();
  expect(model.detail?.document.id).toBe("prd");
  expect(model.pendingLink).toBeDefined();
  await model.retryLink();
  expect(call.mock.calls[3]?.[0]).toMatchObject({
    documentId: "prd",
    revisionId: "r2",
    target: { id: "idea", revision: "r1" },
  });
  expect(call.mock.calls[5]).toEqual(call.mock.calls[3]);
  expect(call.mock.calls.filter(([input]) => input.op === "create")).toHaveLength(1);
});
it("does not overwrite an unsaved edit on refresh or conflict", async () => {
  const { model, call } = setup(library, detail, new Error("changed"));
  await model.start();
  await model.open("idea");
  model.edit("body");
  model.body = "mine";
  await model.refresh();
  await model.save();
  expect(call.mock.calls[2]?.[0]).toMatchObject({
    op: "append",
    parentRevisionId: "r1",
    expectedVersion: 1,
  });
  expect(model.body).toBe("mine");
  expect(model.error).toContain("changed");
});
it("provides a distinct outcome brief and a structured execution intent", () => {
  expect(templates.ship).toContain("Success measures");
  expect(JSON.parse(templates.intent).criteria[0].id).toBeTruthy();
});
it("captures a thought without requiring a separate title and enforces UTF-8 size", async () => {
  const { model, call } = setup(
    library,
    { type: "saved", documentId: "idea", revisionId: "r1" },
    detail,
  );
  await model.start(undefined, true);
  model.body = "🚋".repeat(17000);
  await model.save();
  expect(model.error).toMatch(/bytes/);
  expect(call).toHaveBeenCalledTimes(1);
  model.body = "\n## Offline on trains\nNo reception";
  await model.save();
  expect(call.mock.calls[1]?.[0]).toMatchObject({ title: "Offline on trains" });
});
it("retains the saved ID when fetching the new document fails", async () => {
  const { model, call } = setup(
    library,
    { type: "saved", documentId: "idea", revisionId: "r1" },
    new Error("timeout"),
    detail,
  );
  await model.start(undefined, true);
  model.body = "Train";
  await model.save();
  expect(model.savedId).toBe("idea");
  await model.open("idea");
  expect(model.savedId).toBeUndefined();
  expect(call.mock.calls.filter(([req]) => req.op === "create")).toHaveLength(1);
});
it("requires the current version and head to restore a historical revision", async () => {
  const earlier = { ...detail, revisionId: "older" };
  const { model, call } = setup(
    library,
    earlier,
    { type: "saved", documentId: "idea", revisionId: "new" },
    detail,
  );
  await model.start();
  await model.open("idea", "older");
  model.confirmRestore();
  await model.save();
  expect(call.mock.calls[2]?.[0]).toMatchObject({
    op: "restore",
    expectedVersion: 1,
    parentRevisionId: "r1",
    sourceRevisionId: "older",
  });
});
it("anchors feedback to the exact passage and revision", async () => {
  const { model, call } = setup(
    library,
    detail,
    { type: "saved", documentId: "idea", revisionId: "r1" },
    { type: "comments", items: [], nextCursor: null },
  );
  await model.start();
  await model.open("idea");
  model.quote = "train";
  model.comment = "Check tunnels too";
  await model.post();
  expect(call.mock.calls[2]?.[0]).toMatchObject({
    op: "comment",
    anchor: { quote: "train", start: 7, end: 12, revisionId: "r1" },
  });
});
it("offers the same document actions to both clients, and hides edits for viewers", async () => {
  const readOnly = { ...detail, canWrite: false, document: { ...document, canEdit: false } };
  const { model } = setup(library, detail, readOnly);
  const labels = () =>
    libraryControls(model).flatMap((control) =>
      "actions" in control ? control.actions.map((a) => a.label) : [],
    );
  await model.start();
  expect(labels()).toEqual(expect.arrayContaining(["New Idea", "New SHIP", "New PRD"]));
  await model.open("idea");
  expect(labels()).toEqual(
    expect.arrayContaining([
      "Draft SHIP",
      "Draft PRD",
      "Edit content",
      "History",
      "Discussion",
      "Links",
    ]),
  );
  await model.open("idea");
  expect(labels()).not.toContain("Edit content");
  expect(labels()).not.toContain("Draft PRD");
});
it("filters and paginates the library without losing project scope", async () => {
  const { model, call } = setup(
    { ...library, nextCursor: "cursor" },
    { ...library, items: [{ ...document, id: "two" }] },
  );
  await model.list({ projectId: "p", kind: "idea", planningStage: "shaping", search: "Offline" });
  await model.list(model.filters, true);
  expect(call.mock.calls[1]?.[0]).toEqual({ ...call.mock.calls[0]?.[0], cursor: "cursor" });
  expect(model.library?.items.map((d) => d.id)).toEqual(["idea", "two"]);
});
it("only rebases a draft when the editor chooses the newer revision", async () => {
  const latest = {
    ...detail,
    document: { ...document, headRevisionId: "r2", version: 2 },
    revisionId: "r2",
    content: { ...detail.content, text: "Theirs" },
  };
  const { model, call } = setup(
    library,
    detail,
    new Error("changed"),
    latest,
    { type: "saved", documentId: "idea", revisionId: "r3" },
    latest,
  );
  await model.start();
  await model.open("idea");
  model.edit("body");
  model.body = "Mine";
  await model.save();
  await model.compare();
  expect(model.latest?.content.text).toBe("Theirs");
  expect(model.body).toBe("Mine");
  expect(model.detail?.document.version).toBe(1);
  model.rebase();
  model.body += " and theirs";
  await model.save();
  expect(call.mock.calls[4]?.[0]).toMatchObject({
    op: "append",
    parentRevisionId: "r2",
    expectedVersion: 2,
    content: { text: "Mine and theirs" },
  });
});
