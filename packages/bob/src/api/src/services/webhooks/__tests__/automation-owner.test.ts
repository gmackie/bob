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
      values: () => {
        calls.queued(table);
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
const card = vi.hoisted(() => ({ state: "unstarted" }));
vi.mock("../../../handlers/linearSetup", () => ({
  syncTrackerIssue: async (_db: unknown, input: { issueId: string }) => {
    calls.tracked(input);
    return {
      issue: {
        id: input.issueId, identifier: "BOB-136", title: "Test", description: null,
        url: "", priority: 0, labelIds: [], labels: { nodes: [] },
        state: { name: card.state, type: card.state }, project: { id: "p", name: "Bob" },
      },
      workItemId: "work", ownerUserId: "owner", created: true,
      project: { id: "project", key: "BOB", workspaceId: "workspace", automationSettings: { autoDispatch: true } },
    };
  },
}));
vi.mock("../../tracker/kanbangerDelivery", () => ({}));
vi.mock("../../integrations/title-recurrence", () => ({
  CLOSED_STATUSES: [], resolveRecurrence: () => ({ create: true }),
}));
vi.mock("@bob/execution/runtime/taskExecutor", () => ({ executeTask: calls.execute }));

const { processLinearWebhook } = await import("../processLinearWebhook");

afterEach(() => {
  vi.unstubAllEnvs();
  card.state = "unstarted";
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
    }, "delivery", "workspace");
    expect(calls.tracked).toHaveBeenCalledWith({ workspaceId: "workspace", issueId: "issue" });
    expect(calls.processed).toHaveBeenCalledWith("delivery");
    expect(calls.queued).toHaveBeenCalledTimes(owner === "legacy" ? 2 : 0);
    expect(calls.execute).toHaveBeenCalledTimes(owner === "legacy" ? 1 : 0);
  },
);

it.each([
  ["create", "backlog"],
  ["create", "started"],
  ["create", "triage"],
  ["update", "unstarted"],
])("tracks but never runs an unseen issue (%s, %s)", async (action, state) => {
  // Everything that would let the webhook start an agent is on.
  vi.stubEnv("BOB_AUTOMATION_OWNER", "legacy");
  card.state = state;
  await processLinearWebhook("Issue", {
    // The event is stale: only the card as the tracker has it now counts.
    action, type: "Issue", updatedFrom: { stateId: "old" },
    data: { id: "issue", identifier: "BOB-168", state: { type: "unstarted" }, title: "Test" },
  }, "delivery", "workspace");
  expect(calls.tracked).toHaveBeenCalledOnce();
  expect(calls.queued).not.toHaveBeenCalled();
  expect(calls.execute).not.toHaveBeenCalled();
  expect(calls.processed).toHaveBeenCalledWith("delivery");
});
