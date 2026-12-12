import { expect, it, vi } from "vitest";
import type { HandlerContext } from "./context.js";
import { planningDocuments } from "./planningDocuments.js";

function context(role: string | undefined, linearApiUrl: string) {
  const db = {
    query: {
      workspaceMembers: { findFirst: vi.fn(async () => (role ? { role } : undefined)) },
      workspaceIntegrations: { findFirst: vi.fn(async () => ({ apiKey: "secret", linearApiUrl })) },
      projects: { findMany: vi.fn(async () => []) },
    },
  };
  return { db, ctx: { db, userId: "member" } as unknown as HandlerContext };
}

it("requires membership before reading the integration", async () => {
  const { db, ctx } = context(undefined, "https://kb.example/graphql");
  await expect(planningDocuments(ctx, { op: "list", workspaceId: "bob" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  expect(db.query.workspaceIntegrations.findFirst).not.toHaveBeenCalled();
});
it.each([
  "https://api.linear.app/graphql",
  "http://kb.example/graphql",
  "https://u:p@kb.example/graphql",
])("rejects unsupported integration %s", async (url) => {
  const { ctx } = context("admin", url);
  await expect(planningDocuments(ctx, { op: "list", workspaceId: "bob" })).rejects.toThrow(
    /Connect KanBanger/,
  );
});
it("checks the Bob role even when the key can write", async () => {
  const { ctx } = context("viewer", "https://kb.example/graphql");
  await expect(
    planningDocuments(ctx, {
      op: "resolve",
      workspaceId: "bob",
      documentId: "doc",
      commentId: "c",
      resolved: true,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
