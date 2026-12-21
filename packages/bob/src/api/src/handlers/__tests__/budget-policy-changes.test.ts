import { beforeEach, describe, expect, it, vi } from "vitest";

// budget.state carries the policy's change log for the provider pages' audit
// trail: field-level diffs only, newest first, owner-only like the rest of
// the cockpit. Store reads are mocked; their SQL is covered by @bob/db.

const mocks = vi.hoisted(() => ({
  owner: vi.fn(),
  evaluate: vi.fn(),
  decisions: vi.fn(),
  policy: vi.fn(),
  changes: vi.fn(),
}));

vi.mock("@bob/db/client", () => ({ db: {} }));
vi.mock("@bob/db", async (original) => ({
  ...(await original<typeof import("@bob/db")>()),
  readBudgetPolicy: mocks.policy,
  readBudgetPolicyChanges: mocks.changes,
  readRecentBudgetDecisions: mocks.decisions,
}));
vi.mock("../cockpitControls.js", () => ({ assertOwner: mocks.owner, audit: vi.fn() }));
vi.mock("../../services/budget/state.js", () => ({ evaluateBudget: mocks.evaluate }));
vi.mock("../../services/budget/cost.js", () => ({ budgetThroughput: vi.fn() }));

const { budgetState, policyChangeWire } = await import("../budget.js");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.owner.mockResolvedValue(undefined);
  mocks.evaluate.mockResolvedValue({ state: { policy: {} }, verdict: {} });
  mocks.decisions.mockResolvedValue([]);
  mocks.policy.mockResolvedValue(undefined);
  mocks.changes.mockResolvedValue([
    { id: 2, changedBy: "user-1", before: { reservePct: 15 }, after: { reservePct: 20, accounts: { "claude-a.json": { enabled: false } } }, note: "off for Bob", changedAt: new Date("2026-12-20T10:00:00Z") },
    // A write that changed nothing the governor reads is dropped.
    { id: 1, changedBy: "user-1", before: {}, after: { reservePct: 15 }, note: null, changedAt: new Date("2026-12-19T10:00:00Z") },
  ]);
});

describe("budget.state policy changes", () => {
  it("sends only the fields each change touched, and skips empty ones", async () => {
    const out = (await budgetState({ userId: "owner-1" })) as { policyChanges: unknown[] };
    expect(mocks.changes).toHaveBeenCalledWith(expect.anything(), { limit: 30 });
    expect(out.policyChanges).toEqual([
      {
        id: 2,
        changedBy: "user-1",
        changedAt: "2026-12-20T10:00:00.000Z",
        note: "off for Bob",
        changes: [
          { path: "reservePct", before: 15, after: 20 },
          { path: "accounts.claude-a.json", before: null, after: { enabled: false } },
        ],
      },
    ]);
  });

  it("is owner-only", async () => {
    mocks.owner.mockRejectedValue(new Error("owner only"));
    await expect(budgetState({ userId: "member" })).rejects.toThrow("owner only");
    expect(mocks.changes).not.toHaveBeenCalled();
  });

  it("maps one row on its own", () => {
    expect(policyChangeWire({ id: 3, changedBy: null, before: {}, after: {}, note: null, changedAt: new Date(0) }).changes).toEqual([]);
  });
});
