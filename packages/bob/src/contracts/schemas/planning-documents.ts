import { Schema as S } from "effect";

const text = (max: number) => S.String.check(S.isMinLength(1), S.isMaxLength(max));
const id = text(128);
const optional = S.optional;
const nullable = S.NullOr;
const kind = S.Literals(["idea", "ship", "prd", "intent", "epic", "roadmap", "document"]);
const stage = S.Literals(["draft", "shaping", "ready", "active", "done", "parked"]);
const mediaType = S.Literals(["text/markdown", "text/plain", "application/json"]);
const content = S.Struct({ mediaType, text: S.String.check(S.isMaxLength(65536)) });
const anchor = S.Struct({ revisionId: id, start: S.Int, end: S.Int, quote: text(4096) });
const details = { title: text(500), kind, planningStage: stage, ownerUserId: nullable(id) };
const page = { cursor: optional(id) };
const document = { documentId: id };
const key = { idempotencyKey: id };
const edit = { ...document, ...key, expectedVersion: S.Int };
const revision = { ...edit, parentRevisionId: id };
const target = S.Union([
  S.Struct({ kind: S.Literal("document"), id, revision: id }),
  S.Struct({ kind: S.Literal("work_item"), id }),
]);

// Only Bob identifiers for workspace, project and imported work items cross this boundary.
function command<const A extends string, F extends S.Struct.Fields>(op: A, fields: F) {
  return S.Struct({ workspaceId: id, op: S.Literal(op), ...fields });
}
export const PlanningDocumentsInput = S.Union([
  command("list", {
    ...page,
    projectId: optional(id),
    kind: optional(kind),
    planningStage: optional(stage),
    search: optional(text(200)),
  }),
  command("read", { ...document, revisionId: optional(id) }),
  command("create", { ...details, ...key, projectId: optional(id), content }),
  command("update", { ...edit, ...details }),
  command("append", { ...revision, content }),
  command("restore", { ...revision, sourceRevisionId: id }),
  command("history", { ...document, ...page }),
  command("comments", { ...document, ...page, revisionId: optional(id) }),
  command("comment", { ...document, ...key, body: text(10000), anchor }),
  command("reply", { ...document, ...key, body: text(10000), parentId: id }),
  command("resolve", { ...document, commentId: id, resolved: S.Boolean }),
  command("links", { ...document, ...page }),
  command("link", { ...document, ...key, revisionId: id, target }),
  command("members", {}),
  command("issues", { search: optional(text(200)) }),
]);
const record = S.Struct({
  ...details,
  id,
  headRevisionId: id,
  version: S.Int,
  projectId: nullable(id),
  canEdit: S.Boolean,
});
const named = S.Struct({ id, name: S.String });
const comment = S.Struct({
  id,
  parentId: nullable(id),
  anchor,
  authorName: nullable(S.String),
  body: S.String,
  createdAt: S.String,
  resolved: S.Boolean,
});
const link = S.Struct({
  id,
  title: S.String,
  kind: S.Literals(["document", "work_item"]),
  incoming: S.Boolean,
  revision: optional(id),
  documentRevision: optional(id),
});
const more = { nextCursor: nullable(id) };
export const PlanningDocumentsOutput = S.Union([
  S.Struct({
    type: S.Literal("library"),
    items: S.Array(record),
    ...more,
    projects: S.Array(named),
    canWrite: S.Boolean,
  }),
  S.Struct({
    type: S.Literal("detail"),
    document: record,
    revisionId: id,
    digest: S.String,
    content,
    canWrite: S.Boolean,
  }),
  S.Struct({
    type: S.Literal("history"),
    items: S.Array(S.Struct({ id, digest: S.String, createdAt: S.String })),
    ...more,
  }),
  S.Struct({ type: S.Literal("comments"), items: S.Array(comment), ...more }),
  S.Struct({ type: S.Literal("links"), items: S.Array(link), ...more }),
  S.Struct({ type: S.Literal("choices"), items: S.Array(named) }),
  S.Struct({ type: S.Literal("saved"), documentId: id, revisionId: id }),
]);
export type DocumentRequest = typeof PlanningDocumentsInput.Type;
export type DocumentResult = typeof PlanningDocumentsOutput.Type;
export type PlanningDocument = typeof record.Type;
export type DocumentContent = typeof content.Type;
export type DocumentLink = typeof link.Type;
export type DocumentComment = typeof comment.Type;
