import { expect, it, vi } from "vitest";
import type { HandlerContext } from "./context.js";
import { planningDocuments } from "./planningDocuments.js";

function context(role: string | undefined, linearApiUrl: string) {
  const db = {
    query: {
      workspaceMembers: { findFirst: vi.fn(async () => (role ? { role } : undefined)) },
      workspaceIntegrations: { findFirst: vi.fn(async () => ({ apiKey: "secret", linearApiUrl })) },
      projects: { findMany: vi.fn(async () => []) },
      workItems: {
        findMany: vi.fn(async () => [
          { id: "missing", externalId: null, title: "Unlinked", sourceMetadata: null },
          {
            id: "linked",
            externalId: "00000000-0000-4000-8000-000000000001",
            title: "Release",
            sourceMetadata: { trackerIdentifier: "BOB-1" },
          },
        ]),
      },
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

it("omits work items without a KanBanger ID from link choices", async () => {
  const { ctx } = context("member", "https://kb.example/graphql");
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    Response.json({ data: { organization: { id: "remote" } } }),
  );
  try {
    await expect(
      planningDocuments(ctx, { op: "issues", workspaceId: "bob", search: "" }),
    ).resolves.toEqual({ type: "choices", items: [{ id: "linked", name: "BOB-1 · Release" }] });
  } finally {
    request.mockRestore();
  }
});
