import { describe, expect, it, vi } from "vitest";
import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "@bob/ws";
import type { BudgetPolicy, ProxyClientPoolsWire } from "@bob/ws";
import { buildPoolGrid, setAllowed, withAccountEnabled } from "@bob/ws/accounts";
import type { PoolAccount } from "@bob/ws/accounts";
import { FP_BOB, FP_SERVER, IDX_A, IDX_B, poolsDoc } from "@bob/ws/accounts/testing";

import { savePoolPlan, writePools } from "./pool-save";
import type { Manage, ManageAnswer } from "./pool-save";

const A: PoolAccount = { authIndex: IDX_A, accountId: "claude-a.json", provider: "claude", name: "Claude A", status: "ready", weeklyUsedPct: 58 };
const B: PoolAccount = { authIndex: IDX_B, accountId: "claude-b.json", provider: "claude", name: "Claude B", status: "ready", weeklyUsedPct: 20 };
const ACCOUNTS = [A, B];
const CALLERS = { bob: [FP_BOB], server: [FP_SERVER] };
const POLICY = normalizeBudgetPolicy(DEFAULT_BUDGET_POLICY);
const name = (idx: string) => (idx === IDX_A ? "Claude A" : "Claude B");

const doc = poolsDoc();
const grid = buildPoolGrid(doc, CALLERS);
const edited = setAllowed(grid, "bob", A, false, ACCOUNTS);
const savedDoc: ProxyClientPoolsWire = poolsDoc({ pools: [{ name: "bob-runs", clients: [FP_BOB], fallback: "any", providers: { claude: [IDX_B] } }] });

const answering = (answer: ManageAnswer) => vi.fn<Manage>(async () => answer);

describe("writePools", () => {
  it("writes the pools with the ETag they were read with", async () => {
    const manage = answering({ ok: true, etag: "etag-2", data: { kind: "client_pools", ...savedDoc } });
    const outcome = await writePools(manage, { doc, etag: "etag-1" }, edited, name);
    expect(manage).toHaveBeenCalledWith("client_pools_set", { params: { pools: savedDoc.pools, etag: "etag-1" } });
    expect(outcome).toMatchObject({ ok: true, next: { etag: "etag-2" } });
    expect(outcome.next?.doc.pools).toEqual(savedDoc.pools);
  });

  it("refuses to write without an ETag, and asks for a reload", async () => {
    const manage = answering({ ok: true });
    const outcome = await writePools(manage, { doc, etag: null }, edited, name);
    expect(manage).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ ok: false, reload: true });
  });

  it("on a 412 saves nothing, hands back the proxy's pools and says what moved", async () => {
    const theirs = poolsDoc({ pools: [{ name: "bob-runs", clients: [FP_BOB], fallback: "deny", providers: {} }] });
    const manage = answering({ ok: false, conflict: true, etag: "etag-9", data: { kind: "client_pools", ...theirs } });
    const outcome = await writePools(manage, { doc, etag: "etag-1" }, edited, name);
    expect(manage).toHaveBeenCalledTimes(1);
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toMatch(/changed on the proxy since this screen read them, so nothing was saved: Bob runs \(bob-runs\) added/);
    expect(outcome.next).toEqual({ doc: { kind: "client_pools", ...theirs }, etag: "etag-9" });
  });

  it("on a 412 without the proxy's pools asks for a reload", async () => {
    const outcome = await writePools(answering({ ok: false, conflict: true }), { doc, etag: "etag-1" }, edited, name);
    expect(outcome).toMatchObject({ ok: false, reload: true });
    expect(outcome.next).toBeUndefined();
  });

  it("reports a refusal and a failed call", async () => {
    expect((await writePools(answering({ ok: false, detail: "pool names clash" }), { doc, etag: "e" }, edited, name)).text).toBe("The proxy refused: pool names clash");
    const throwing: Manage = async () => {
      throw new Error("offline");
    };
    expect((await writePools(throwing, { doc, etag: "e" }, edited, name)).text).toBe("Nothing was saved: offline");
  });
});

describe("savePoolPlan", () => {
  const offA = withAccountEnabled(POLICY, "claude-a.json", false);
  const okManage = () => answering({ ok: true, etag: "etag-2", data: { kind: "client_pools", ...savedDoc } });

  it("saves the pools first, then the governor", async () => {
    const order: string[] = [];
    const manage = vi.fn<Manage>(async () => {
      order.push("pools");
      return { ok: true, etag: "etag-2", data: { kind: "client_pools", ...savedDoc } };
    });
    const savePolicy = vi.fn(async (_policy: BudgetPolicy, _note: string) => {
      order.push("policy");
    });
    const outcome = await savePoolPlan({ manage, savePolicy, pools: { doc, etag: "etag-1" }, plan: { grid: edited, policy: offA }, note: "off for Bob: Claude A", accountName: name, done: "Bob no longer uses this account." });
    expect(order).toEqual(["pools", "policy"]);
    expect(savePolicy).toHaveBeenCalledWith(offA, "off for Bob: Claude A");
    expect(outcome).toMatchObject({ ok: true, text: "Bob no longer uses this account.", next: { etag: "etag-2" } });
  });

  it("does not touch the governor when the pools were not saved", async () => {
    const savePolicy = vi.fn(async () => undefined);
    const outcome = await savePoolPlan({ manage: answering({ ok: false, conflict: true }), savePolicy, pools: { doc, etag: "etag-1" }, plan: { grid: edited, policy: offA }, note: "n", accountName: name, done: "done" });
    expect(savePolicy).not.toHaveBeenCalled();
    expect(outcome.ok).toBe(false);
  });

  it("reports a governor failure after the pools landed, instead of dropping it", async () => {
    const savePolicy = vi.fn(async () => {
      throw new Error("policy rejected");
    });
    const outcome = await savePoolPlan({ manage: okManage(), savePolicy, pools: { doc, etag: "etag-1" }, plan: { grid: edited, policy: offA }, note: "n", accountName: name, done: "done" });
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toMatch(/^The pools were saved, but the governor did not take the matching change: policy rejected\. The two now disagree/);
    // The saved pools still move the screen on.
    expect(outcome.next?.etag).toBe("etag-2");
  });

  it("saves the governor alone when the pools do not change, and reports its failure", async () => {
    const manage = okManage();
    const failing = vi.fn(async () => {
      throw new Error("forbidden");
    });
    const outcome = await savePoolPlan({ manage, savePolicy: failing, pools: null, plan: { grid: null, policy: offA }, note: "n", accountName: name, done: "done" });
    expect(manage).not.toHaveBeenCalled();
    expect(outcome).toEqual({ ok: false, text: "The governor did not change: forbidden" });
  });

  it("will not write pools it has not read", async () => {
    const manage = okManage();
    const outcome = await savePoolPlan({ manage, savePolicy: vi.fn(async () => undefined), pools: null, plan: { grid: edited, policy: null }, note: "n", accountName: name, done: "done" });
    expect(manage).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ ok: false, reload: true });
  });
});
