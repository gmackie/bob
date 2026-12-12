import type {
  DocumentRequest,
  DocumentResult,
  PlanningDocument,
  DocumentComment,
} from "@gmacko/bob/contracts";
export type Kind = PlanningDocument["kind"];
export type Stage = PlanningDocument["planningStage"];
type Result<T extends DocumentResult["type"]> = Extract<DocumentResult, { type: T }>;
type Command<T extends DocumentRequest["op"]> = Extract<DocumentRequest, { op: T }>;
type Detail = Result<"detail">;
type Panel =
  | "library"
  | "detail"
  | "create"
  | "body"
  | "properties"
  | "history"
  | "comments"
  | "links"
  | "find"
  | "issues"
  | "restore";
export const kinds: Record<Kind, string> = {
  idea: "Idea",
  ship: "SHIP",
  prd: "PRD",
  intent: "Intent",
  epic: "EPIC",
  roadmap: "Roadmap",
  document: "Document",
};
export const stages: Record<Stage, string> = {
  draft: "Draft",
  shaping: "Shaping",
  ready: "Ready for review",
  active: "In progress",
  done: "Planning complete",
  parked: "Parked",
};
const headings = (...labels: string[]) => labels.map((s) => "## " + s + "\n\n").join("\n");
export const templates: Record<Kind, string> = {
  idea: "",
  ship: headings(
    "Customer outcome",
    "Scope",
    "Out of scope",
    "Success measures",
    "Evidence to collect",
  ),
  prd: headings(
    "Problem and audience",
    "Requirements",
    "User experience",
    "Non-goals",
    "Acceptance criteria",
    "Risks and open questions",
  ),
  intent: JSON.stringify({ instructions: "", criteria: [{ id: "AC-1", text: "" }] }, null, 2),
  epic: headings("Outcome", "Work items", "Dependencies", "Definition of done"),
  roadmap: headings("Now", "Next", "Later"),
  document: "",
};
export type Choice = { id: string; name: string };
function message(error: unknown) {
  return error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
    ? error.message
    : "Unable to reach KanBanger. Try again.";
}

// One instance per mounted workspace. It never writes in response to a refresh.
export class DocumentLibrary {
  private listeners = new Set<() => void>();
  private serial = 0;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.serial;
  notify = () => {
    this.serial++;
    this.listeners.forEach((fn) => fn());
  };
  panel: Panel = "library";
  busy = false;
  error = "";
  library?: Result<"library">;
  detail?: Detail;
  latest?: Detail;
  history?: Result<"history">;
  comments?: Result<"comments">;
  links?: Result<"links">;
  candidates?: Result<"library">;
  members: readonly Choice[] = [];
  issues: readonly Choice[] = [];
  filters: Pick<Command<"list">, "projectId" | "kind" | "planningStage" | "search"> = {};
  search = "";
  lookup = "";
  kind: Kind = "idea";
  stage: Stage = "draft";
  owner: string | null = null;
  project?: string;
  title = "";
  body = "";
  quote = "";
  comment = "";
  reply?: DocumentComment;
  source?: Detail;
  savedId?: string;
  pendingLink?: Command<"link">;
  private previous?: { value: string; key: string };
  private initialIdea = false;
  private expanded = false;
  constructor(
    readonly workspaceId: string,
    private call: (input: DocumentRequest) => Promise<DocumentResult>,
    private newId: () => string,
    readonly openIssue: (id: string) => void,
  ) {}
  private async run(task: () => Promise<void>) {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.notify();
    try {
      await task();
    } catch (error) {
      this.error = message(error);
    } finally {
      this.busy = false;
      this.notify();
    }
  }
  private async request<T extends DocumentResult["type"]>(
    type: T,
    input: DocumentRequest,
  ): Promise<Result<T>> {
    const result = await this.call(input);
    if (result.type !== type) throw new Error("Unexpected planning response. Refresh Bob.");
    return result as Result<T>;
  }
  // Keep the retry key for an unchanged payload after an ambiguous response.
  private keyed<A extends object>(fields: A) {
    const value = JSON.stringify(fields);
    if (this.previous?.value !== value) this.previous = { value, key: this.newId() };
    return { ...fields, idempotencyKey: this.previous.key, workspaceId: this.workspaceId };
  }
  private show(panel: Panel) {
    this.panel = panel;
    this.error = "";
    this.notify();
  }
  start(projectId?: string, idea = false) {
    this.initialIdea = idea;
    this.filters = { projectId };
    return this.list(this.filters);
  }
  list(filters = this.filters, more = false) {
    return this.run(async () => {
      const data = await this.request("library", {
        op: "list",
        workspaceId: this.workspaceId,
        ...filters,
        cursor: more ? (this.library?.nextCursor ?? undefined) : undefined,
      });
      this.library =
        more && this.library ? { ...data, items: [...this.library.items, ...data.items] } : data;
      this.expanded = more;
      this.filters = filters;
      this.search = filters.search ?? "";
      this.detail = undefined;
      this.pendingLink = undefined;
      this.show("library");
      if (this.initialIdea && data.canWrite) this.compose("idea");
      this.initialIdea = false;
    });
  }
  refresh() {
    if (
      this.panel === "library" &&
      !this.pendingLink &&
      !this.savedId &&
      this.search === (this.filters.search ?? "") &&
      !this.expanded
    )
      return this.list();
    if (
      this.panel === "detail" &&
      this.detail &&
      !this.pendingLink &&
      this.detail.revisionId === this.detail.document.headRevisionId
    )
      return this.open(this.detail.document.id);
  }
  private async load(documentId: string, revisionId?: string) {
    this.detail = await this.request("detail", {
      op: "read",
      workspaceId: this.workspaceId,
      documentId,
      revisionId,
    });
    this.latest = undefined;
    this.savedId = undefined;
    this.reply = undefined;
    this.quote = "";
    this.comment = "";
    this.show("detail");
  }
  open(id: string, revision?: string) {
    return this.run(async () => {
      await this.load(id, revision);
      if (this.pendingLink?.documentId !== id) this.pendingLink = undefined;
    });
  }
  compose(kind: Kind, source?: Detail) {
    this.latest = undefined;
    this.source = source;
    this.kind = kind;
    this.stage = "draft";
    this.owner = null;
    this.title = source?.document.title ?? "";
    this.project = source ? (source.document.projectId ?? undefined) : this.filters.projectId;
    this.body = templates[kind];
    this.previous = undefined;
    this.show("create");
  }
  compare() {
    return this.run(async () => {
      const latest = await this.request("detail", {
        op: "read",
        workspaceId: this.workspaceId,
        documentId: this.detail!.document.id,
      });
      if (latest.document.version === this.detail!.document.version) {
        throw new Error("This is still the latest revision. Check the draft and retry.");
      }
      this.latest = latest;
    });
  }
  rebase() {
    if (!this.latest?.document.canEdit) return;
    this.detail = this.latest;
    this.latest = undefined;
    this.error = "";
    this.previous = undefined;
    this.notify();
  }
  edit(mode: "properties" | "body") {
    this.latest = undefined;
    const { document, content } = this.detail!;
    this.kind = document.kind;
    this.stage = document.planningStage;
    this.owner = document.ownerUserId;
    this.title = document.title;
    this.body = content.text;
    this.previous = undefined;
    this.show(mode);
  }
  owners() {
    return this.run(async () => {
      this.members = (
        await this.request("choices", { op: "members", workspaceId: this.workspaceId })
      ).items;
    });
  }
  cancel() {
    this.reply = undefined;
    this.quote = "";
    this.comment = "";
    this.show(this.detail ? "detail" : "library");
  }
  save() {
    return this.run(async () => {
      let title = this.title.trim();
      if (this.panel === "create" && this.kind === "idea" && !title) {
        const first = this.body
          .split("\n")
          .map((line) => line.replace(/^\s*[#>*-]+\s*/, "").trim())
          .find(Boolean);
        title = Array.from(first ?? "")
          .slice(0, 120)
          .join("");
      }
      const fields = { kind: this.kind, planningStage: this.stage, ownerUserId: this.owner, title };
      if ((this.panel === "create" || this.panel === "properties") && !title)
        throw new Error("Enter a title or describe your idea.");
      if (this.panel === "create" || this.panel === "body") {
        if (new TextEncoder().encode(this.body).length > 65536)
          throw new Error("Limit content to 65,536 UTF-8 bytes.");
        const json =
          this.panel === "create"
            ? this.kind === "intent"
            : this.detail?.content.mediaType === "application/json";
        if (json) {
          try {
            JSON.parse(this.body);
          } catch {
            throw new Error("Fix the JSON syntax before saving.");
          }
        }
      }
      const current = this.detail;
      if (this.panel === "create") {
        const mediaType =
          this.kind === "intent" ? ("application/json" as const) : ("text/markdown" as const);
        const created = await this.request(
          "saved",
          this.keyed({
            op: "create" as const,
            ...fields,
            projectId: this.project,
            content: { mediaType, text: this.body } as const,
          }),
        );
        // Creation is committed. A link or detail read failure must never repeat it.
        this.detail = undefined;
        this.savedId = created.documentId;
        this.show("library");
        if (this.source) {
          this.pendingLink = this.keyed({
            op: "link" as const,
            documentId: created.documentId,
            revisionId: created.revisionId,
            target: {
              kind: "document" as const,
              id: this.source.document.id,
              revision: this.source.revisionId,
            },
          });
          try {
            await this.request("saved", this.pendingLink);
            this.pendingLink = undefined;
          } catch {
            /* retry separately */
          }
        }
        await this.load(created.documentId);
        return;
      }
      if (!current) return;
      const edit = { documentId: current.document.id, expectedVersion: current.document.version };
      const parent = { ...edit, parentRevisionId: current.document.headRevisionId };
      if (this.panel === "properties") {
        await this.request("saved", this.keyed({ op: "update" as const, ...edit, ...fields }));
      } else if (this.panel === "body") {
        await this.request(
          "saved",
          this.keyed({
            op: "append" as const,
            ...parent,
            content: { ...current.content, text: this.body },
          }),
        );
      } else if (this.panel === "restore") {
        await this.request(
          "saved",
          this.keyed({ op: "restore" as const, ...parent, sourceRevisionId: current.revisionId }),
        );
      } else return;
      this.savedId = edit.documentId;
      this.show("detail");
      await this.load(edit.documentId);
    });
  }
  retryLink() {
    return this.run(async () => {
      if (!this.pendingLink) return;
      await this.request("saved", this.pendingLink);
      this.pendingLink = undefined;
    });
  }
  confirmRestore() {
    this.show("restore");
  }
  private async related(panel: "history" | "comments" | "links", more = false) {
    const doc = this.detail!;
    const base = { workspaceId: this.workspaceId, documentId: doc.document.id };
    if (panel === "history") {
      const data = await this.request("history", {
        ...base,
        op: panel,
        cursor: more ? (this.history?.nextCursor ?? undefined) : undefined,
      });
      this.history =
        more && this.history ? { ...data, items: [...this.history.items, ...data.items] } : data;
    } else if (panel === "comments") {
      const data = await this.request("comments", {
        ...base,
        op: panel,
        revisionId: doc.revisionId,
        cursor: more ? (this.comments?.nextCursor ?? undefined) : undefined,
      });
      this.comments =
        more && this.comments ? { ...data, items: [...this.comments.items, ...data.items] } : data;
    } else {
      const data = await this.request("links", {
        ...base,
        op: panel,
        cursor: more ? (this.links?.nextCursor ?? undefined) : undefined,
      });
      this.links =
        more && this.links ? { ...data, items: [...this.links.items, ...data.items] } : data;
    }
    this.show(panel);
  }
  browse(panel: "history" | "comments" | "links", more = false) {
    return this.run(() => this.related(panel, more));
  }
  find(panel: "find" | "issues", more = false) {
    return this.run(async () => {
      if (panel !== this.panel) this.lookup = "";
      const base = { workspaceId: this.workspaceId, search: this.lookup.trim() || undefined };
      if (panel === "find") {
        const data = await this.request("library", {
          ...base,
          op: "list",
          cursor: more ? (this.candidates?.nextCursor ?? undefined) : undefined,
        });
        this.candidates =
          more && this.candidates
            ? { ...data, items: [...this.candidates.items, ...data.items] }
            : data;
      } else this.issues = (await this.request("choices", { ...base, op: "issues" })).items;
      this.show(panel);
    });
  }
  link(target: Command<"link">["target"]) {
    return this.run(async () => {
      const { document, revisionId } = this.detail!;
      await this.request(
        "saved",
        this.keyed({ op: "link" as const, documentId: document.id, revisionId, target }),
      );
      this.show("detail");
      await this.related("links");
    });
  }
  post() {
    return this.run(async () => {
      const { document, revisionId, content } = this.detail!;
      const common = { documentId: document.id, body: this.comment.trim() };
      if (!common.body) throw new Error("Enter a comment.");
      if (this.reply) {
        await this.request(
          "saved",
          this.keyed({
            ...common,
            op: "reply" as const,
            parentId: this.reply.parentId ?? this.reply.id,
          }),
        );
      } else {
        const quote = this.quote;
        const start = content.text.indexOf(quote);
        if (!quote || start < 0) throw new Error("Quote text from this revision exactly.");
        if (content.text.indexOf(quote, start + 1) !== -1)
          throw new Error("Include more of the passage to identify a unique quote.");
        await this.request(
          "saved",
          this.keyed({
            ...common,
            op: "comment" as const,
            anchor: { revisionId, start, end: start + quote.length, quote },
          }),
        );
      }
      this.reply = undefined;
      this.quote = "";
      this.comment = "";
      this.previous = undefined;
      await this.related("comments");
    });
  }
  resolve(comment: DocumentComment) {
    return this.run(async () => {
      await this.request("saved", {
        op: "resolve",
        workspaceId: this.workspaceId,
        documentId: this.detail!.document.id,
        commentId: comment.id,
        resolved: !comment.resolved,
      });
      await this.related("comments");
    });
  }
}
