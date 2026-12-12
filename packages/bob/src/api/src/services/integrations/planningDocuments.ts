import { TRPCError } from "@trpc/server";
import type {
  DocumentRequest,
  DocumentResult,
  PlanningDocument,
  DocumentContent,
  DocumentLink,
} from "@gmacko/bob/contracts";

type Issue = { id: string; name: string; externalId: string };
interface Connection {
  apiUrl: string;
  apiKey: string;
  canWrite: boolean;
  projects: { id: string; name: string; linearProjectId: string | null }[];
  issues: (filter: { id?: string; externalId?: string; search?: string }) => Promise<Issue[]>;
  send: (url: string, init: RequestInit) => Promise<Response>;
}
type Remote = Omit<PlanningDocument, "canEdit" | "projectId"> & {
  workspaceId: string;
  visibility: string;
  archived: boolean;
  canEdit?: boolean;
  projectId?: string | null;
  location?: { kind: string; projectId?: string };
};
type Ref = { workspaceId: string; authority: string; kind: string; id: string; revision?: string };
type Page<A> = { items: A[]; nextCursor: string | null };
function fail(message: string, code: "CONFLICT" | "FORBIDDEN" = "CONFLICT"): never {
  throw new TRPCError({ code, message });
}
function segment(id: string) {
  if (!id || id === "." || id === ".." || /[\/\\]/.test(id)) fail("Invalid KanBanger identifier.");
  return encodeURIComponent(id);
}
function query(fields: Record<string, string | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value) params.set(key, value);
  return params.size ? "?" + params.toString() : "";
}

export async function runDocuments(
  connection: Connection,
  input: DocumentRequest,
): Promise<DocumentResult> {
  const { apiUrl, apiKey, canWrite, projects, issues, send } = connection;
  const write = !["list", "read", "history", "comments", "links", "members", "issues"].includes(
    input.op,
  );
  if (write && !canWrite) fail("This workspace is read only.", "FORBIDDEN");
  async function request<T>(
    url: string,
    authorization: string,
    method = "GET",
    body?: unknown,
  ): Promise<T> {
    try {
      const response = await send(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.status === 409)
        fail(
          "KanBanger rejected this change. The document may have changed. Review the latest revision before retrying.",
        );
      if (response.status === 401 || response.status === 403)
        fail("Check the KanBanger integration permissions.", "FORBIDDEN");
      if (response.status === 404) fail("This KanBanger document or feature is unavailable.");
      if (!response.ok)
        fail("KanBanger could not complete this request (" + response.status + ").");
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      fail("No confirmation from KanBanger. Retry the same request to check it.");
    }
  }
  const projectId = "projectId" in input ? input.projectId : undefined;
  const project = projects.find((p) => p.id === projectId)?.linearProjectId;
  if (projectId && !project) fail("Connect this project to KanBanger first.");
  const org = await request<{ data?: { organization?: { id: string } } }>(apiUrl, apiKey, "POST", {
    query: "query BobPlanningWorkspace { organization { id } }",
  });
  const workspaceId = org.data?.organization?.id;
  if (!workspaceId) fail("KanBanger could not identify the workspace.");
  const root = new URL(apiUrl).origin + "/api/workspaces/" + segment(workspaceId);
  const api = <T>(path: string, method?: string, body?: unknown) =>
    request<T>(root + path, "Bearer " + apiKey, method, body);

  // The credential belongs to the integration. Never expose its private shelves or
  // project documents outside the projects explicitly connected to this Bob workspace.
  function visible(d: Remote): PlanningDocument | null {
    if (d.workspaceId !== workspaceId || d.archived || d.visibility !== "workspace") return null;
    if (d.location && d.location.kind !== (d.projectId ? "project" : "workspace")) return null;
    if (d.location?.projectId && d.location.projectId !== d.projectId) return null;
    const local = projects.find((p) => p.linearProjectId && p.linearProjectId === d.projectId);
    if (d.projectId && !local) return null;
    const { id, title, kind, planningStage, ownerUserId, version, headRevisionId } = d;
    return {
      id,
      title,
      kind,
      planningStage,
      ownerUserId,
      version,
      headRevisionId,
      projectId: local?.id ?? null,
      canEdit: canWrite && d.canEdit !== false,
    };
  }
  const requireShared = (d: Remote) =>
    visible(d) ?? fail("Document unavailable in this workspace.", "FORBIDDEN");
  if (input.op === "list") {
    if (!(await api<{ enabled: boolean }>("/reference-settings")).enabled)
      fail("Enable references in KanBanger to use planning documents.");
    const data = await api<Page<Remote>>(
      "/documents" +
        query({
          projectId: project ?? undefined,
          kind: input.kind,
          planningStage: input.planningStage,
          search: input.search,
          cursor: input.cursor,
          limit: "40",
        }),
    );
    return {
      type: "library",
      canWrite,
      projects: projects.filter((p) => p.linearProjectId).map(({ id, name }) => ({ id, name })),
      items: data.items.flatMap((d) => {
        const shared = visible(d);
        return shared && (!project || d.projectId === project) ? [shared] : [];
      }),
      nextCursor: data.nextCursor,
    };
  }
  if (input.op === "members") {
    const members = await api<{ user: { id: string; name: string | null } }[]>("/members");
    return {
      type: "choices",
      items: members.map(({ user }) => ({ id: user.id, name: user.name || user.id })),
    };
  }
  if (input.op === "issues") {
    return {
      type: "choices",
      items: (await issues({ search: input.search })).map(({ id, name }) => ({ id, name })),
    };
  }
  if (
    (input.op === "create" || input.op === "append") &&
    new TextEncoder().encode(input.content.text).length > 65536
  )
    fail("Limit content to 65,536 UTF-8 bytes.");
  if ((input.op === "create" || input.op === "update") && !input.title.trim())
    fail("Enter a title.");
  if (input.op === "create") {
    const { kind, title, planningStage, ownerUserId, idempotencyKey } = input;
    const fields = { idempotencyKey, title: title.trim(), kind, planningStage, ownerUserId };
    const created = requireShared(
      await api<Remote>("/documents", "POST", {
        ...fields,
        visibility: "workspace",
        projectId: project ?? undefined,
        content: input.content,
      }),
    );
    return { type: "saved", documentId: created.id, revisionId: created.headRevisionId };
  }
  const { documentId } = input;
  const path = "/documents/" + segment(documentId);
  const doc = requireShared(await api<Remote>(path));
  if (doc.id !== documentId) fail("Unexpected KanBanger document.");
  if (write && !doc.canEdit) fail("This document is read only.", "FORBIDDEN");
  const saved = { type: "saved" as const, documentId, revisionId: doc.headRevisionId };
  const subject = { workspaceId, authority: "workgraph", kind: "document", id: documentId };
  switch (input.op) {
    case "read": {
      const revisionId = input.revisionId ?? doc.headRevisionId;
      const rev = await api<{
        id: string;
        workspaceId: string;
        documentId: string;
        content: DocumentContent;
        digest: string;
      }>(path + "/revisions/" + segment(revisionId));
      if (rev.workspaceId !== workspaceId || rev.documentId !== documentId || rev.id !== revisionId)
        fail("Unexpected KanBanger revision.");
      return {
        type: "detail",
        document: doc,
        revisionId,
        content: rev.content,
        digest: rev.digest,
        canWrite,
      };
    }
    case "update": {
      const { kind, title, planningStage, ownerUserId, idempotencyKey, expectedVersion } = input;
      const updated = requireShared(
        await api<Remote>(path, "PATCH", {
          kind,
          title: title.trim(),
          planningStage,
          ownerUserId,
          idempotencyKey,
          expectedVersion,
        }),
      );
      return { ...saved, revisionId: updated.headRevisionId };
    }
    case "restore":
    case "append": {
      const { idempotencyKey, expectedVersion, parentRevisionId } = input;
      const revision = await api<{ id: string }>(
        path + "/revisions" + (input.op === "restore" ? "/restore" : ""),
        "POST",
        {
          idempotencyKey,
          expectedVersion,
          parentRevisionId,
          ...(input.op === "restore"
            ? { sourceRevisionId: input.sourceRevisionId }
            : { content: input.content }),
        },
      );
      return { ...saved, revisionId: revision.id };
    }
    case "history": {
      const data = await api<Page<{ id: string; createdAt: string; digest: string }>>(
        path + "/revisions" + query({ cursor: input.cursor }),
      );
      return { type: "history", items: data.items, nextCursor: data.nextCursor };
    }
    case "comments": {
      const data = await api<Omit<Extract<DocumentResult, { type: "comments" }>, "type">>(
        path + "/comments" + query({ cursor: input.cursor, revisionId: input.revisionId }),
      );
      return { type: "comments", items: data.items, nextCursor: data.nextCursor };
    }
    case "comment":
    case "reply": {
      const { idempotencyKey, body } = input;
      await api(path + "/comments", "POST", {
        idempotencyKey,
        body,
        ...(input.op === "reply" ? { parentId: input.parentId } : { anchor: input.anchor }),
      });
      return saved;
    }
    case "resolve":
      await api(path + "/comments/" + segment(input.commentId), "PATCH", {
        resolved: input.resolved,
      });
      return saved;
    case "link": {
      const { target, revisionId, idempotencyKey } = input;
      let ref: Ref;
      if (target.kind === "document") {
        if (target.id === documentId) fail("Choose another document.");
        const linked = requireShared(await api<Remote>("/documents/" + segment(target.id)));
        if (linked.id !== target.id) fail("Unexpected link target.");
        ref = {
          workspaceId,
          authority: "workgraph",
          kind: "document",
          id: target.id,
          revision: target.revision,
        };
      } else {
        const [issue] = await issues({ id: target.id });
        if (!issue) fail("Choose an imported KanBanger issue.");
        ref = { workspaceId, authority: "workgraph", kind: "work_item", id: issue.externalId };
      }
      await api("/relations", "POST", {
        idempotencyKey,
        source: { ...subject, revision: revisionId },
        predicate: "references",
        target: ref,
      });
      return saved;
    }
    case "links": {
      const data = await api<Page<{ source: Ref; target: Ref; predicate: string }>>(
        "/relations/query",
        "POST",
        { subject, direction: "both", revisionScope: "all", cursor: input.cursor, limit: 12 },
      );
      const items: DocumentLink[] = [];
      for (const edge of data.items) {
        const incoming = edge.target.kind === "document" && edge.target.id === documentId;
        const here = incoming ? edge.target : edge.source;
        if (
          here.authority !== "workgraph" ||
          here.workspaceId !== workspaceId ||
          here.kind !== "document" ||
          here.id !== documentId
        )
          continue;
        const other = incoming ? edge.source : edge.target;
        const documentRevision = here.revision;
        if (
          edge.predicate !== "references" ||
          other.workspaceId !== workspaceId ||
          other.authority !== "workgraph"
        )
          continue;
        if (other.kind === "document") {
          const linked = visible(await api<Remote>("/documents/" + segment(other.id)));
          if (linked && linked.id === other.id)
            items.push({
              id: linked.id,
              title: linked.title,
              kind: "document",
              incoming,
              revision: other.revision,
              documentRevision,
            });
        } else if (other.kind === "work_item") {
          const [issue] = await issues({ externalId: other.id });
          if (issue)
            items.push({
              id: issue.id,
              title: issue.name,
              kind: "work_item",
              incoming,
              documentRevision,
            });
        }
      }
      return { type: "links", items, nextCursor: data.nextCursor };
    }
  }
}
