import type { PlanningDocument } from "@gmacko/bob/contracts";
import {
  kinds,
  stages,
  type DocumentLibrary,
  type Kind,
  type Stage,
  type Choice,
} from "./document-library-model.js";
export { DocumentLibrary, kinds, stages, templates } from "./document-library-model.js";

// The two clients render these controls with their own accessible platform primitives.
export type LibraryAction = { label: string; run: () => void; primary?: boolean };
export type LibraryControl =
  | { type: "actions"; actions: LibraryAction[] }
  | {
      type: "field";
      label: string;
      value: string;
      change: (value: string) => void;
      limit: number;
      lines: number;
      placeholder?: string;
    }
  | {
      type: "select";
      label: string;
      value: string;
      choices: readonly Choice[];
      change: (value: string) => void;
    }
  | { type: "card"; title: string; meta?: string; body?: string; actions: LibraryAction[] }
  | { type: "text"; text: string; style: "title" | "note" | "content" };
const action = (label: string, run: () => void, primary = false): LibraryAction => ({
  label,
  run,
  primary,
});
const options = (names: Record<string, string>) =>
  Object.entries(names).map(([id, name]) => ({ id, name }));

export function libraryControls(m: DocumentLibrary) {
  const controls: LibraryControl[] = [];
  const actions = (...values: (LibraryAction | false | undefined)[]) => {
    const actions = values.filter((v): v is LibraryAction => !!v);
    if (actions.length) controls.push({ type: "actions", actions });
  };
  const text = (text: string, style: "title" | "note" | "content" = "note") =>
    controls.push({ type: "text", text, style });
  const card = (title: string, meta?: string, body?: string, ...actions: LibraryAction[]) =>
    controls.push({ type: "card", title, meta, body, actions });
  const field = (
    label: string,
    key: "title" | "search" | "body" | "lookup" | "quote" | "comment",
    limit: number,
    lines = 1,
    placeholder?: string,
  ) =>
    controls.push({
      type: "field",
      label,
      value: m[key],
      change: (v) => {
        m[key] = v;
        m.notify();
      },
      limit,
      lines,
      placeholder,
    });
  const select = (
    label: string,
    value: string | undefined,
    choices: readonly Choice[],
    change: (value: string) => void,
  ) =>
    controls.push({
      type: "select",
      label,
      value: value ?? "",
      choices,
      change: (v) => {
        change(v);
        m.notify();
      },
    });
  const { detail: d, panel, library } = m;
  const projects = library?.projects ?? [];
  const projectName = (doc: PlanningDocument) =>
    projects.find((p) => p.id === doc.projectId)?.name ?? "Workspace";
  const meta = (doc: PlanningDocument) =>
    [kinds[doc.kind], stages[doc.planningStage], projectName(doc), "v" + doc.version].join(" · ");
  const allProjects = [{ id: "", name: "All connected projects" }, ...projects];
  const ownerName = (id: string) => m.members.find((o) => o.id === id)?.name ?? id;
  const editorial = "Stages track planning only. Approval and agent runs are separate.";
  if (m.pendingLink) {
    card(
      "Document saved",
      "The source link still needs to be saved.",
      undefined,
      action("Retry link", () => m.retryLink(), true),
      action("Continue without link", () => {
        m.pendingLink = undefined;
        m.notify();
      }),
    );
  }
  if (m.savedId) {
    const id = m.savedId;
    card(
      "Saved in KanBanger",
      "The latest content could not be loaded.",
      undefined,
      action("Open saved document", () => m.open(id), true),
    );
    return controls;
  }
  if (panel === "library") {
    text("Planning documents", "title");
    if (!library) {
      if (!m.busy) actions(action("Try again", () => m.list()));
      return controls;
    }
    text("Shared with the KanBanger workspace. " + editorial);
    if (library.canWrite)
      actions(
        ...(["idea", "ship", "prd", "intent", "epic", "roadmap", "document"] as const).map((kind) =>
          action("New " + kinds[kind], () => m.compose(kind), kind === "idea"),
        ),
      );
    const f = { ...m.filters, search: m.search.trim() || undefined };
    select("Project", f.projectId, allProjects, (v) => m.list({ ...f, projectId: v || undefined }));
    select("Type", f.kind, [{ id: "", name: "All types" }, ...options(kinds)], (v) =>
      m.list({ ...f, kind: (v as Kind) || undefined }),
    );
    select("Stage", f.planningStage, [{ id: "", name: "All stages" }, ...options(stages)], (v) =>
      m.list({ ...f, planningStage: (v as Stage) || undefined }),
    );
    field("Search", "search", 200, 1, "Title or content");
    actions(
      action("Search", () => m.list({ ...f, search: m.search.trim() || undefined }), true),
      action("Clear filters", () => m.list({})),
      action("Refresh", () => m.list()),
    );
    if (!library.items.length)
      text(
        library.nextCursor
          ? "No shared documents on this page."
          : "No shared documents match these filters.",
      );
    for (const doc of library.items)
      card(
        doc.title,
        meta(doc),
        undefined,
        action("Open", () => m.open(doc.id)),
      );
    if (library.nextCursor) actions(action("Load more", () => m.list(m.filters, true)));
    return controls;
  }
  if (panel === "create" || panel === "properties" || panel === "body") {
    const creating = panel === "create";
    text(
      creating
        ? "New " + kinds[m.kind]
        : panel === "properties"
          ? "Document details"
          : "Edit " + kinds[m.kind],
      "title",
    );
    if (creating)
      text("Visible to the KanBanger workspace. Saving creates a document without starting work.");
    if (creating && m.source)
      card(
        "Source · " + m.source.document.title,
        "Links to revision " + m.source.revisionId,
        m.source.content.text,
      );
    if (panel !== "body") {
      field(
        creating && m.kind === "idea" ? "Title (optional)" : "Title",
        "title",
        500,
        1,
        creating && m.kind === "idea"
          ? "Defaults to the first line of notes"
          : "Give this " + kinds[m.kind] + " a title",
      );
      if (creating)
        select("Location", m.project, [{ id: "", name: "Workspace" }, ...projects], (v) => {
          m.project = v || undefined;
        });
      else
        select("Type", m.kind, options(kinds), (v) => {
          m.kind = v as Kind;
        });
      select("Stage", m.stage, options(stages), (v) => {
        m.stage = v as Stage;
      });
      text(editorial);
      if (m.members.length)
        select(
          "Editorial owner",
          m.owner ?? "",
          [{ id: "", name: "Unassigned" }, ...m.members],
          (v) => {
            m.owner = v || null;
          },
        );
      else
        actions(
          action(m.owner ? "Change owner · " + ownerName(m.owner) : "Assign owner", () =>
            m.owners(),
          ),
        );
    }
    if (panel !== "properties") {
      if (m.kind === "intent")
        text(
          "Agent SDLC requires JSON with instructions and a list of criteria. Each criterion needs a unique id and text.",
        );
      field(
        m.kind === "idea" ? "Notes" : creating && m.kind !== "intent" ? "Markdown" : "Content",
        "body",
        65536,
        m.kind === "idea" ? 5 : 16,
        "What should change, and who benefits?",
      );
    }
    if (m.latest) {
      const latest = m.latest.document;
      card(
        "Latest · " + latest.title,
        meta(latest) + " · " + (latest.ownerUserId ? ownerName(latest.ownerUserId) : "Unassigned"),
        m.latest.content.text,
      );
      text(
        "Your draft is still above. Combine the changes you want to keep, then use the latest version as the base before saving.",
      );
      actions(
        m.latest.document.canEdit && action("Keep draft on latest version", () => m.rebase(), true),
        action("Discard edits and reload latest", () => m.open(latest.id)),
      );
      return controls;
    }
    actions(
      action(
        creating
          ? "Create " + kinds[m.kind]
          : panel === "properties"
            ? "Save details"
            : "Save revision",
        () => m.save(),
        true,
      ),
      action("Cancel", () => m.cancel()),
    );
    if (m.error && d && !creating)
      actions(
        action("Compare with latest", () => m.compare()),
        action("Discard edits and reload latest", () => m.open(d.document.id)),
      );
    return controls;
  }
  if (!d) return controls;
  const doc = d.document;
  const historical = d.revisionId !== doc.headRevisionId;
  actions(
    action("All documents", () => m.list()),
    panel !== "detail" && action("Back to document", () => m.cancel()),
  );
  text(doc.title, "title");
  text(meta(doc) + (historical ? " · Earlier revision" : ""));
  if (panel === "detail") {
    if (doc.ownerUserId) {
      text("Editorial owner · " + ownerName(doc.ownerUserId));
      if (!m.members.length) actions(action("Show owner name", () => m.owners()));
    }
    if (historical)
      actions(
        action("View current revision", () => m.open(doc.id)),
        doc.canEdit && action("Restore…", () => m.confirmRestore()),
      );
    else
      actions(
        doc.canEdit && action("Edit content", () => m.edit("body"), true),
        doc.canEdit && action("Edit details", () => m.edit("properties")),
        action("Refresh", () => m.open(doc.id)),
      );
    actions(
      action("History", () => m.browse("history")),
      action("Discussion", () => m.browse("comments")),
      action("Links", () => m.browse("links")),
    );
    text(d.content.text || "No notes yet.", "content");
    if (d.canWrite && !m.pendingLink) {
      text("Create a linked draft from this revision");
      actions(
        ...(["ship", "prd", "intent", "epic"] as const)
          .filter((k) => k !== doc.kind)
          .map((k) => action("Draft " + kinds[k], () => m.compose(k, d))),
      );
    }
    text("Document " + doc.id + " · Revision " + d.revisionId + " · sha256:" + d.digest);
  } else if (panel === "restore") {
    text("Restore this revision as the new head? The current text will remain in history.");
    text(d.content.text, "content");
    actions(action("Restore as new revision", () => m.save(), true));
  } else if (panel === "history") {
    for (const r of m.history?.items ?? [])
      card(
        new Date(r.createdAt).toLocaleString(),
        r.id === doc.headRevisionId ? "Current revision" : r.id,
        undefined,
        action("View revision", () => m.open(doc.id, r.id)),
      );
    if (m.history?.nextCursor) actions(action("Older revisions", () => m.browse("history", true)));
  } else if (panel === "links") {
    if (doc.canEdit)
      actions(
        action("Link document", () => m.find("find")),
        action("Link issue", () => m.find("issues")),
      );
    if (!m.links?.items.length) text("No visible links on this page.");
    for (const link of m.links?.items ?? [])
      card(
        link.title,
        (link.incoming ? "Referenced by" : "References") +
          " · " +
          (link.kind === "document" ? "Document" : "Issue") +
          (link.documentRevision && link.documentRevision !== d.revisionId
            ? " · Different source revision"
            : ""),
        undefined,
        action(link.kind === "document" ? "Open document" : "Open issue", () =>
          link.kind === "document" ? m.open(link.id, link.revision) : m.openIssue(link.id),
        ),
      );
    if (m.links?.nextCursor) actions(action("More links", () => m.browse("links", true)));
  } else if (panel === "find" || panel === "issues") {
    field(panel === "find" ? "Find a document" : "Find an imported KanBanger issue", "lookup", 200);
    actions(action("Search", () => m.find(panel)));
    if (panel === "find") {
      const rows = m.candidates?.items.filter((c) => c.id !== doc.id) ?? [];
      if (!rows.length) text("No other documents on this page.");
      for (const c of rows)
        card(
          c.title,
          meta(c),
          undefined,
          action("Link revision", () =>
            m.link({ kind: "document", id: c.id, revision: c.headRevisionId }),
          ),
        );
      if (m.candidates?.nextCursor) actions(action("More documents", () => m.find(panel, true)));
    } else {
      if (!m.issues.length) text("No matching issues. Sync KanBanger projects to import work.");
      for (const issue of m.issues)
        card(
          issue.name,
          undefined,
          undefined,
          action("Link issue", () => m.link({ kind: "work_item", id: issue.id })),
        );
    }
  } else if (panel === "comments") {
    text("Discussion on this revision · Posts use the workspace’s KanBanger account.");
    text(d.content.text, "content");
    if (!m.comments?.items.length) text("No comments yet.");
    for (const c of m.comments?.items ?? []) {
      const operations: LibraryAction[] = [];
      if (doc.canEdit && !c.parentId) {
        if (!c.resolved)
          operations.push(
            action("Reply", () => {
              m.reply = c;
              m.notify();
            }),
          );
        operations.push(action(c.resolved ? "Reopen" : "Resolve", () => m.resolve(c)));
      }
      card(
        (c.parentId ? "↳ " : "") + (c.authorName ?? "KanBanger member"),
        new Date(c.createdAt).toLocaleString() + (c.resolved ? " · Resolved" : ""),
        "“" + c.anchor.quote + "”\n" + c.body,
        ...operations,
      );
    }
    if (m.comments?.nextCursor) actions(action("More comments", () => m.browse("comments", true)));
    if (doc.canEdit) {
      if (m.reply) text("Replying to " + m.reply.body);
      else field("Exact passage from this revision", "quote", 4096, 2, "Paste a unique quote");
      field("Comment", "comment", 10000, 3);
      actions(
        action(m.reply ? "Send reply" : "Post comment", () => m.post(), true),
        !!m.reply &&
          action("Cancel reply", () => {
            m.reply = undefined;
            m.notify();
          }),
      );
    }
  }
  return controls;
}
