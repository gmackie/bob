import { afterEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  tracked: vi.fn(),
  queued: vi.fn(),
  execute: vi.fn(async () => ({ taskRunId: "run" })),
  processed: vi.fn(),
}));
vi.mock("@bob/db", () => ({ and: vi.fn(), eq: vi.fn(), inArray: vi.fn(), notInArray: vi.fn(), sql: vi.fn() }));
vi.mock("@bob/db/schema", () => ({
  dispatchBatches: "batch", dispatchItems: "item", workItems: "work",
  workspaceIntegrations: {}, workspaceMembers: {},
}));
vi.mock("@bob/db/client", () => ({
  db: {
    query: {
      workspaceMembers: { findFirst: async () => ({ userId: "owner" }) },
      workItems: { findFirst: async () => undefined },
    },
    select: () => ({ from: () => ({ where: () =>
      Object.assign([{ workspaceId: "workspace" }], { limit: async () => [] }),
    }) }),
    insert: (table: string) => ({
      values: (row: unknown) => {
        if (table === "work") calls.tracked(row);
        else calls.queued(table);
        return { returning: async () => [{ id: table }] };
      },
    }),
    update: () => ({ set: () => ({ where: vi.fn() }) }),
  },
}));
vi.mock("@bob/telemetry", () => ({
  traceWebhook: (_: string, __: string, run: () => Promise<void>) => run(),
}));
vi.mock("../processWebhook", () => ({
  markDeliveryProcessed: calls.processed,
  markDeliveryFailed: vi.fn(),
}));
vi.mock("../../linear/ensureLinearProject", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureLinearProject: async () => ({
    project: { id: "project", key: "BOB", workspaceId: "workspace", automationSettings: { autoDispatch: true } },
  }),
}));
vi.mock("../../tracker/changesRequested", () => ({}));
vi.mock("../../integrations/title-recurrence", () => ({
  CLOSED_STATUSES: [], resolveRecurrence: () => ({ create: true }),
}));
vi.mock("@bob/execution/runtime/taskExecutor", () => ({ executeTask: calls.execute }));

const { processLinearWebhook } = await import("../processLinearWebhook");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each(["paused", "coordinator", undefined, "legacy"])(
  "keeps intake and respects the runtime automation owner %s",
  async (owner) => {
    vi.stubEnv("BOB_AUTOMATION_OWNER", owner);
    await processLinearWebhook("Issue", {
      action: "create", type: "Issue", BOB_AUTOMATION_OWNER: "legacy",
      data: {
        id: "issue", identifier: "BOB-136", team: { id: "team" },
        state: { type: "unstarted" }, title: "Test", labels: [],
      },
    }, "delivery");
    expect(calls.tracked).toHaveBeenCalledWith(expect.objectContaining({ externalId: "issue" }));
    expect(calls.processed).toHaveBeenCalledWith("delivery");
    expect(calls.queued).toHaveBeenCalledTimes(owner === "legacy" ? 2 : 0);
    expect(calls.execute).toHaveBeenCalledTimes(owner === "legacy" ? 1 : 0);
  },
);

it.each(["create", "update"])(
  "tracks an unseen issue someone else started as backlog, without running it (%s)",
  async (action) => {
    // Everything that would let the webhook start an agent is on.
    vi.stubEnv("BOB_AUTOMATION_OWNER", "legacy");
    await processLinearWebhook("Issue", {
      action, type: "Issue", updatedFrom: { stateId: "todo" },
      data: {
        id: "issue", identifier: "BOB-168", team: { id: "team" },
        state: { type: "started" }, title: "Test", labels: [],
      },
    }, "delivery");
    expect(calls.tracked).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: "issue", status: "backlog" }),
    );
    expect(calls.queued).not.toHaveBeenCalled();
    expect(calls.execute).not.toHaveBeenCalled();
    expect(calls.processed).toHaveBeenCalledWith("delivery");
  },
);
