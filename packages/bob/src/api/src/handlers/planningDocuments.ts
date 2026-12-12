import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "@bob/db";
import { projects, workspaceMembers, workspaceIntegrations, workItems } from "@bob/db/schema";
import type { DocumentRequest } from "@gmacko/bob/contracts";
import { runDocuments } from "../services/integrations/planningDocuments.js";
import { kanbangerOrigin } from "../services/tracker/kanbangerDelivery.js";
import type { HandlerContext } from "./context.js";

export async function planningDocuments({ db, userId }: HandlerContext, input: DocumentRequest) {
  const { workspaceId } = input;
  const membership = await db.query.workspaceMembers.findFirst({
    where: and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
    columns: { role: true },
  });
  if (!membership) throw new TRPCError({ code: "NOT_FOUND" });
  const integration = await db.query.workspaceIntegrations.findFirst({
    where: and(
      eq(workspaceIntegrations.workspaceId, workspaceId),
      eq(workspaceIntegrations.provider, "linear"),
      eq(workspaceIntegrations.enabled, true),
    ),
    columns: { apiKey: true, linearApiUrl: true },
  });
  const apiUrl = integration?.linearApiUrl;
  if (!integration?.apiKey || !apiUrl || !kanbangerOrigin(apiUrl)?.startsWith("https://")) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "Connect KanBanger in this workspace’s integration settings to use planning documents.",
    });
  }
  const connected = await db.query.projects.findMany({
    where: and(eq(projects.workspaceId, workspaceId), eq(projects.planningProvider, "linear")),
    columns: { id: true, name: true, linearProjectId: true },
  });
  return runDocuments(
    {
      apiUrl,
      apiKey: integration.apiKey,
      projects: connected,
      send: (url, init) => fetch(url, init),
      canWrite: ["owner", "admin", "member"].includes(membership.role),
      async issues({ id, search, externalId }) {
        const rows = await db.query.workItems.findMany({
          where: and(
            eq(workItems.workspaceId, workspaceId),
            eq(workItems.externalProvider, "linear"),
            sql`${workItems.externalId} ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
            id ? eq(workItems.id, id) : undefined,
            externalId ? eq(workItems.externalId, externalId) : undefined,
            search
              ? sql`(${workItems.title} ilike ${"%" + search + "%"} or ${workItems.sourceMetadata}->>'trackerIdentifier' ilike ${"%" + search + "%"})`
              : undefined,
          ),
          columns: { id: true, title: true, externalId: true, sourceMetadata: true },
          limit: 40,
        });
        return rows.flatMap((row) => {
          if (!row.externalId) return [];
          const identifier = (row.sourceMetadata as { trackerIdentifier?: string } | null)
            ?.trackerIdentifier;
          return {
            id: row.id,
            name: (identifier ? identifier + " · " : "") + row.title,
            externalId: row.externalId,
          };
        });
      },
    },
    input,
  );
}
