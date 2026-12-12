"use client";

import { useSearchParams, useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";

import { cn } from "@gmacko/core/ui";
import { PlanningDocuments } from "~/components/planning/document-library";
import { PlanningDashboard } from "~/components/planning/planning-dashboard";
import { useBobRpcClient } from "~/rpc/react";

type WorkspaceSummary = {
  id: string;
  name?: string | null;
  slug?: string | null;
};

export default function PlanningDashboardPage() {
  const rpc = useBobRpcClient();
  const router = useRouter();
  const searchParams = useSearchParams();

  const { data: workspaceRows } = useQuery({
    queryKey: ["rpc", "planning.listWorkspaces"],
    queryFn: () => rpc.planning.listWorkspaces() as Promise<WorkspaceSummary[]>,
    staleTime: 60_000,
  });
  const workspaces = (workspaceRows ?? []) as WorkspaceSummary[];

  const workspaceParam = searchParams?.get("workspace") ?? null;
  const currentWorkspace =
    (workspaceParam ? workspaces.find((w) => w.id === workspaceParam) : workspaces?.[0]) ?? null;

  const documents = searchParams?.get("view") === "documents";
  const projectId = searchParams?.get("project") || undefined;
  const newIdea = searchParams?.get("new") === "idea";

  return (
    <div className="flex flex-col gap-4">
      {workspaces.length > 1 && (
        <div className="flex items-center gap-1 rounded-lg border border-border bg-card p-1">
          {workspaces.map((ws: any) => (
            <button
              key={ws.id}
              onClick={() =>
                router.push(`/planning?workspace=${ws.id}${documents ? "&view=documents" : ""}`)
              }
              className={cn(
                "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                ws.id === currentWorkspace?.id
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/50",
              )}
            >
              {ws.name || ws.id.slice(0, 8)}
            </button>
          ))}
        </div>
      )}
      {currentWorkspace && (
        <nav aria-label="Planning views" className="flex flex-wrap gap-2">
          {["Sessions", "Ideas, SHIPs & PRDs"].map((label, index) => (
            <button
              key={label}
              aria-pressed={documents === (index === 1)}
              className={cn(
                "rounded-lg border border-border px-4 py-2 text-sm font-medium",
                documents === (index === 1)
                  ? "bg-primary text-primary-foreground"
                  : "hover:bg-muted",
              )}
              onClick={() =>
                router.push(
                  `/planning?workspace=${currentWorkspace.id}${index ? "&view=documents" : ""}`,
                )
              }
            >
              {label}
            </button>
          ))}
        </nav>
      )}
      {documents ? (
        currentWorkspace && (
          <PlanningDocuments
            key={JSON.stringify([currentWorkspace.id, projectId, newIdea])}
            workspaceId={currentWorkspace.id}
            projectId={projectId}
            newIdea={newIdea}
          />
        )
      ) : (
        <PlanningDashboard workspaceId={currentWorkspace?.id} />
      )}
    </div>
  );
}
