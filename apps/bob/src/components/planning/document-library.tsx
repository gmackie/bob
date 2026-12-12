"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import { useRouter } from "next/navigation";
import { DocumentLibrary, libraryControls, type LibraryAction } from "@gmacko/bob-client/documents";
import { getWorkItemEntryHref } from "~/components/work-items/work-item-entry-model";
import { useBobRpcClient } from "~/rpc/react";

export function PlanningDocuments({
  workspaceId,
  projectId,
  newIdea,
}: {
  workspaceId: string;
  projectId?: string;
  newIdea: boolean;
}) {
  const rpc = useBobRpcClient();
  const router = useRouter();
  const [model] = useState(
    () =>
      new DocumentLibrary(
        workspaceId,
        rpc.planning.documents,
        () => crypto.randomUUID(),
        (id) => router.push(getWorkItemEntryHref(id, "planning", workspaceId)),
      ),
  );
  useEffect(() => {
    void model.start(projectId, newIdea);
    const focus = () => {
      void model.refresh();
    };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [model, projectId, newIdea]);
  return <DocumentPanel model={model} />;
}

export function DocumentPanel({ model }: { model: DocumentLibrary }) {
  useSyncExternalStore(model.subscribe, model.snapshot, model.snapshot);
  const editing = ["body", "properties", "create"].includes(model.panel) || !!model.comment;
  useEffect(() => {
    if (!editing) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [editing]);
  const buttons = (actions: LibraryAction[]) => (
    <div className="flex flex-wrap items-center gap-2">
      {actions.map((a) => (
        <button
          key={a.label}
          type="button"
          disabled={model.busy}
          onClick={a.run}
          className={
            "rounded-lg px-3 py-2 text-sm font-medium transition-colors disabled:opacity-50 " +
            (a.primary
              ? "bg-primary text-primary-foreground hover:opacity-90"
              : "border border-border bg-background hover:bg-muted")
          }
        >
          {a.label}
        </button>
      ))}
    </div>
  );
  const inputClass =
    "block w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground focus:ring-2 focus:ring-primary/50";
  return (
    <section
      aria-label="KanBanger planning documents"
      aria-busy={model.busy}
      className="rounded-2xl border border-border bg-card p-4 md:p-6"
    >
      <div
        role="status"
        className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground"
      >
        KanBanger {model.busy ? " · Syncing…" : ""}
      </div>
      {model.error && (
        <p
          role="alert"
          className="mb-4 rounded-lg border border-destructive/50 p-3 text-sm text-destructive"
        >
          {model.error}
        </p>
      )}
      <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-6">
        {libraryControls(model).map((c, index) => {
          const key = model.panel + "-" + index;
          switch (c.type) {
            case "text":
              if (
                c.style === "content" &&
                model.panel === "detail" &&
                model.detail?.content.mediaType === "text/markdown"
              )
                return (
                  <div
                    key={key}
                    className="prose prose-sm dark:prose-invert col-span-full max-w-none break-words rounded-xl bg-background p-5"
                  >
                    <ReactMarkdown skipHtml components={{ img: ({ alt }) => <span>{alt}</span> }}>
                      {c.text}
                    </ReactMarkdown>
                  </div>
                );
              return c.style === "title" ? (
                <h2
                  key={key}
                  className="col-span-full break-words font-display text-2xl font-semibold"
                >
                  {c.text}
                </h2>
              ) : (
                <p
                  key={key}
                  className={
                    "col-span-full whitespace-pre-wrap break-words " +
                    (c.style === "note"
                      ? "text-sm text-muted-foreground"
                      : "rounded-xl border border-border bg-background p-5 text-sm leading-7")
                  }
                >
                  {c.text}
                </p>
              );
            case "actions":
              return (
                <div key={key} className="col-span-full">
                  {buttons(c.actions)}
                </div>
              );
            case "select":
              return (
                <label
                  key={key}
                  className="flex min-w-0 flex-col gap-1 text-xs font-medium md:col-span-2"
                >
                  {c.label}
                  <select
                    disabled={model.busy}
                    className={inputClass}
                    value={c.value}
                    onChange={(e) => c.change(e.currentTarget.value)}
                  >
                    {c.choices.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.name}
                      </option>
                    ))}
                  </select>
                </label>
              );
            case "field": {
              const props = {
                disabled: model.busy,
                maxLength: c.limit,
                value: c.value,
                placeholder: c.placeholder,
                className: inputClass,
              };
              return (
                <label key={key} className="col-span-full flex flex-col gap-1 text-xs font-medium">
                  {c.label}
                  {c.lines === 1 ? (
                    <input
                      {...props}
                      onChange={(e) => c.change(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter") return;
                        if (model.panel === "library")
                          void model.list({
                            ...model.filters,
                            search: c.value.trim() || undefined,
                          });
                        if (model.panel === "issues" || model.panel === "find")
                          void model.find(model.panel);
                      }}
                    />
                  ) : (
                    <textarea
                      {...props}
                      rows={c.lines}
                      onChange={(e) => c.change(e.currentTarget.value)}
                    />
                  )}
                </label>
              );
            }
            case "card":
              return (
                <article
                  key={key}
                  className="col-span-full flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background/50 p-4"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <h3 className="break-words font-semibold">{c.title}</h3>
                    {c.meta && (
                      <p className="mt-1 break-words text-xs text-muted-foreground">{c.meta}</p>
                    )}
                    {c.body && (
                      <p className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
                        {c.body}
                      </p>
                    )}
                  </div>
                  {buttons(c.actions)}
                </article>
              );
          }
        })}
      </div>
    </section>
  );
}
