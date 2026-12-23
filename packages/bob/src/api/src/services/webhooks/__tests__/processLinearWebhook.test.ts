import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  markDeliveryFailed as MarkDeliveryFailedFn,
  markDeliveryProcessed as MarkDeliveryProcessedFn,
} from "../processWebhook.js";
import type { executeTask as ExecuteTaskFn } from "@bob/execution/runtime/taskExecutor";

const dbQueryMocks = {
  workItemsFindFirst: vi.fn(),
  projectsFindFirst: vi.fn(),
  workspaceMembersFindFirst: vi.fn(),
};

const dbSelectMock = vi.fn();
const dbSelectFromMock = vi.fn();
const dbSelectWhereMock = vi.fn();
const dbSelectThenMock = vi.fn<
  (fn: (rows: Record<string, unknown>[]) => unknown) => unknown
>();

const dbInsertMock = vi.fn();
const dbInsertValuesMock = vi.fn();
const dbInsertReturningMock = vi.fn<() => Promise<Record<string, unknown>[]>>();

const dbUpdateMock = vi.fn();
const dbUpdateSetMock = vi.fn();
const dbUpdateWhereMock = vi.fn();

const mockDb = {
  query: {
    workItems: { findFirst: dbQueryMocks.workItemsFindFirst },
    projects: { findFirst: dbQueryMocks.projectsFindFirst },
    workspaceMembers: { findFirst: dbQueryMocks.workspaceMembersFindFirst },
  },
  select: () => {
    dbSelectMock();
    return {
      from: (table: unknown) => {
        dbSelectFromMock(table);
        return {
          where: (cond: unknown) => {
            dbSelectWhereMock(cond);
            return {
              then: (fn: (rows: Record<string, unknown>[]) => unknown) => dbSelectThenMock(fn),
            };
          },
        };
      },
    };
  },
  insert: (table: unknown) => {
    dbInsertMock(table);
    return {
      values: (values: unknown) => {
        dbInsertValuesMock(values);
        return {
          returning: () => dbInsertReturningMock(),
        };
      },
    };
  },
  update: (table: unknown) => {
    dbUpdateMock(table);
    return {
      set: (values: unknown) => {
        dbUpdateSetMock(values);
        return {
          where: (cond: unknown) => {
            dbUpdateWhereMock(cond);
            return Promise.resolve();
          },
        };
      },
    };
  },
};

vi.mock("@bob/db/client", () => ({ db: mockDb }));

const mockMarkDeliveryProcessed = vi.fn<typeof MarkDeliveryProcessedFn>();
const mockMarkDeliveryFailed = vi.fn<typeof MarkDeliveryFailedFn>();

vi.mock("../processWebhook", () => ({
  markDeliveryProcessed: (...args: Parameters<typeof MarkDeliveryProcessedFn>) =>
    mockMarkDeliveryProcessed(...args),
  markDeliveryFailed: (...args: Parameters<typeof MarkDeliveryFailedFn>) =>
    mockMarkDeliveryFailed(...args),
}));

const mockExecuteTask = vi.fn<typeof ExecuteTaskFn>();
vi.mock("@bob/execution/runtime/taskExecutor", () => ({
  executeTask: (...args: Parameters<typeof ExecuteTaskFn>) => mockExecuteTask(...args),
}));

const mockApplyChangesRequested = vi.fn<(...args: unknown[]) => Promise<unknown>>();
vi.mock("../../tracker/changesRequested", () => ({
  applyChangesRequested: (...args: unknown[]) => mockApplyChangesRequested(...args),
}));

const { processLinearWebhook } = await import("../processLinearWebhook");

interface LinearWebhookLabel {
  id: string;
  name: string;
}

interface LinearWebhookState {
  id: string;
  name: string;
  type: string;
}

interface LinearIssuePayload {
  // `processLinearWebhook`'s real parameter type is `Record<string, unknown>`
  // (genuinely untyped webhook JSON, per its own comment) — this index
  // signature keeps this concretely-typed test fixture structurally
  // assignable to that real signature, since the fixture IS just JSON data.
  [key: string]: unknown;
  action: string;
  type: string;
  createdAt: string;
  data: {
    id: string;
    identifier: string;
    title: string;
    description: string;
    priority: number;
    state: LinearWebhookState;
    team: { id: string; key: string };
    project: { id: string; name: string };
    assignee: null;
    labels: LinearWebhookLabel[];
    creatorId: string;
  };
  url: string;
  updatedFrom?: Record<string, unknown>;
}

function makeIssuePayload(
  overrides: Record<string, unknown> = {},
): LinearIssuePayload {
  return {
    action: "create",
    type: "Issue",
    createdAt: "2026-05-03T00:00:00Z",
    data: {
      id: "linear-issue-1",
      identifier: "BOB-42",
      title: "Implement feature X",
      description: "Build the thing",
      priority: 2,
      state: { id: "state-1", name: "Todo", type: "unstarted" },
      team: { id: "team-linear-1", key: "BOB" },
      project: { id: "linear-proj-1", name: "Bob Project" },
      assignee: null,
      labels: [],
      creatorId: "user-ext-1",
    },
    url: "https://linear.app/team/BOB-42",
    ...overrides,
  };
}

describe("processLinearWebhook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("marks non-Issue events as processed without handling", async () => {
    const payload = { action: "create", type: "Comment", data: {} };
    await processLinearWebhook("Comment", payload, "delivery-1");

    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-1");
    expect(dbQueryMocks.workItemsFindFirst).not.toHaveBeenCalled();
  });

  it("skips bob-originated issues (bob-managed label)", async () => {
    const payload = makeIssuePayload();
    payload.data.labels = [{ id: "lbl-1", name: "bob-managed" }];

    dbSelectThenMock.mockImplementation((fn) =>
      fn([{ webhookSigningSecret: null, linearTeamId: "team-linear-1" }]),
    );

    await processLinearWebhook("Issue", payload, "delivery-2");

    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-2");
    expect(dbInsertMock).not.toHaveBeenCalled();
  });

  it("skips when no matching project found", async () => {
    const payload = makeIssuePayload();

    dbSelectThenMock.mockImplementation((fn) => fn([]));

    await processLinearWebhook("Issue", payload, "delivery-3");

    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-3");
    expect(mockExecuteTask).not.toHaveBeenCalled();
  });

  it("takes a queued item out of the queue when someone else starts it", async () => {
    const payload = makeIssuePayload({
      action: "update",
      updatedFrom: { stateId: "old-state" },
    });
    payload.data.state = { id: "state-2", name: "In Progress", type: "started" };

    dbQueryMocks.workItemsFindFirst.mockResolvedValueOnce({
      id: "work-item-1",
      status: "todo",
      externalId: "linear-issue-1",
      externalProvider: "linear",
    });

    await processLinearWebhook("Issue", payload, "delivery-4");

    expect(dbUpdateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "backlog" }),
    );
    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-4");
  });

  it("cancels work item on issue.remove", async () => {
    const payload = makeIssuePayload({ action: "remove" });

    dbQueryMocks.workItemsFindFirst.mockResolvedValueOnce({
      id: "work-item-1",
      externalId: "linear-issue-1",
      externalProvider: "linear",
    });

    await processLinearWebhook("Issue", payload, "delivery-5");

    expect(dbUpdateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: "cancelled" }),
    );
    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-5");
  });

  it("ignores issue.update when no matching work item exists", async () => {
    const payload = makeIssuePayload({
      action: "update",
      updatedFrom: { stateId: "old-state" },
    });

    dbQueryMocks.workItemsFindFirst.mockResolvedValueOnce(null);

    await processLinearWebhook("Issue", payload, "delivery-6");

    expect(dbUpdateMock).not.toHaveBeenCalled();
    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-6");
  });

  it("marks delivery failed on processing error", async () => {
    const payload = makeIssuePayload({ action: "update" });
    payload.updatedFrom = { stateId: "old-state" };

    dbQueryMocks.workItemsFindFirst.mockRejectedValueOnce(
      new Error("DB connection failed"),
    );

    await expect(
      processLinearWebhook("Issue", payload, "delivery-7"),
    ).rejects.toThrow("DB connection failed");

    expect(mockMarkDeliveryFailed).toHaveBeenCalledWith(
      "delivery-7",
      "DB connection failed",
    );
  });

  it("routes a Kanbanger `Changes requested:` comment to the work item", async () => {
    mockApplyChangesRequested.mockResolvedValueOnce({ applied: true, workItemId: "wi-1", route: "repair" });
    const payload = {
      action: "create",
      type: "Comment",
      data: { id: "comment-1", body: "Changes requested: add a test", issueId: "linear-issue-1", issue: { id: "linear-issue-1", identifier: "BOB-42" } },
    };

    await processLinearWebhook("Comment", payload, "delivery-8");

    expect(mockApplyChangesRequested).toHaveBeenCalledWith(mockDb, {
      issueKeys: ["linear-issue-1", "linear-issue-1", "BOB-42"],
      commentId: "comment-1",
      body: "Changes requested: add a test",
      source: "webhook",
    });
    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-8");
  });

  it("leaves an item Bob is running alone when the tracker reports it started", async () => {
    const payload = makeIssuePayload({ action: "update", updatedFrom: { stateId: "todo-state" } });
    payload.data.state = { id: "state-2", name: "In Progress", type: "started" };
    dbQueryMocks.workItemsFindFirst.mockResolvedValueOnce({ id: "work-item-1", status: "in_progress" });

    await processLinearWebhook("Issue", payload, "delivery-10");

    expect(dbUpdateMock).not.toHaveBeenCalled();
  });

  it("still closes an item Bob is running when the tracker completes it", async () => {
    const payload = makeIssuePayload({ action: "update", updatedFrom: { stateId: "state-2" } });
    payload.data.state = { id: "state-3", name: "Done", type: "completed" };
    dbQueryMocks.workItemsFindFirst.mockResolvedValueOnce({ id: "work-item-1", status: "in_progress" });

    await processLinearWebhook("Issue", payload, "delivery-11");

    expect(dbUpdateSetMock).toHaveBeenCalledWith(expect.objectContaining({ status: "done" }));
  });

  it("does not strand an in_review item as in_progress when the reviewer bounces it", async () => {
    const payload = makeIssuePayload({ action: "update", updatedFrom: { stateId: "review-state" } });
    payload.data.state = { id: "state-2", name: "In Progress", type: "started" };
    dbQueryMocks.workItemsFindFirst.mockResolvedValueOnce({
      id: "work-item-1",
      status: "in_review",
      externalId: "linear-issue-1",
      externalProvider: "linear",
    });

    await processLinearWebhook("Issue", payload, "delivery-9");

    expect(dbUpdateMock).not.toHaveBeenCalled();
    expect(mockMarkDeliveryProcessed).toHaveBeenCalledWith("delivery-9");
  });
});
