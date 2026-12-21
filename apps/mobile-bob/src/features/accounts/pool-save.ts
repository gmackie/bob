import type { BudgetPolicy, ProxyClientPoolsWire, ProxyManageAction, ProxyManageData, ProxyManageParams } from "@bob/ws";
import { describePoolChanges, poolLabeller, poolsFromGrid } from "@bob/ws/accounts";
import type { PoolGrid } from "@bob/ws/accounts";

/**
 * Saving a pool switch from the phone, the way the web saves one:
 *
 * - the pools go first, written with the ETag they were read with; a 412
 *   (someone changed them since) saves nothing, hands back the proxy's
 *   current document to show, and says what moved;
 * - the governor's half goes second, and only once the pools are saved; if
 *   it fails, the outcome says the two now disagree instead of dropping it.
 *
 * No React here: the screen passes in `manage` (proxyControl.manage) and
 * `savePolicy` (budget.setPolicy), so the rules are tested on their own.
 */

export interface ManageAnswer {
  ok: boolean;
  detail?: string;
  conflict?: boolean;
  etag?: string;
  data?: ProxyManageData;
}

export type Manage = (action: ProxyManageAction, options?: { accountId?: string; params?: ProxyManageParams }) => Promise<ManageAnswer>;

export interface PoolsDocState {
  doc: ProxyClientPoolsWire;
  etag: string | null;
}

export interface SaveOutcome {
  ok: boolean;
  text: string;
  /** The proxy's pools after the save, or after a 412: store them so the screen moves on. */
  next?: PoolsDocState;
  /** Re-read the pools: they changed and the proxy did not say how. */
  reload?: boolean;
}

const why = (error: unknown) => (error instanceof Error && error.message ? error.message : "no answer");

/** Write a grid with the ETag its document was read with. Never throws. */
export async function writePools(manage: Manage, state: PoolsDocState, grid: PoolGrid, accountName: (authIndex: string) => string): Promise<SaveOutcome> {
  const { pools, error } = poolsFromGrid(grid);
  if (error) return { ok: false, text: error };
  if (!state.etag) return { ok: false, text: "The proxy sent no ETag with the pools, so Bob cannot write them safely. Pull to reload and try again.", reload: true };
  let answer: ManageAnswer;
  try {
    answer = await manage("client_pools_set", { params: { pools, etag: state.etag } });
  } catch (failure) {
    return { ok: false, text: `Nothing was saved: ${why(failure)}` };
  }
  const current = answer.data?.kind === "client_pools" ? answer.data : undefined;
  if (answer.conflict) {
    const moved = current ? describePoolChanges(state.doc.pools, current.pools, { accountName, poolLabel: poolLabeller(grid) }) : [];
    return {
      ok: false,
      text: `The pools changed on the proxy since this screen read them, so nothing was saved${moved.length ? `: ${moved.join("; ")}` : ""}. The switches now show the proxy's pools; try again.`,
      ...(current ? { next: { doc: current, etag: answer.etag ?? null } } : { reload: true }),
    };
  }
  if (!answer.ok || !current) return { ok: false, text: `The proxy refused: ${answer.detail ?? "no answer"}` };
  return { ok: true, text: "Saved. The proxy applies the pools to the next request.", next: { doc: current, etag: answer.etag ?? null } };
}

export interface PoolPlanToSave {
  grid: PoolGrid | null;
  policy: BudgetPolicy | null;
}

/**
 * Both halves of a switch: the pools, then the governor. A failed half is
 * reported, naming which half landed.
 */
export async function savePoolPlan(input: {
  manage: Manage;
  savePolicy: (policy: BudgetPolicy, note: string) => Promise<void>;
  pools: PoolsDocState | null;
  plan: PoolPlanToSave;
  note: string;
  accountName: (authIndex: string) => string;
  /** The success line, when both halves landed. */
  done: string;
}): Promise<SaveOutcome> {
  const { plan } = input;
  let next: PoolsDocState | undefined;
  if (plan.grid) {
    if (!input.pools) return { ok: false, text: "The proxy's pools are not read yet, so nothing was saved.", reload: true };
    const written = await writePools(input.manage, input.pools, plan.grid, input.accountName);
    if (!written.ok) return written;
    next = written.next;
  }
  if (plan.policy) {
    try {
      await input.savePolicy(plan.policy, input.note);
    } catch (failure) {
      return {
        ok: false,
        text: plan.grid
          ? `The pools were saved, but the governor did not take the matching change: ${why(failure)}. The two now disagree; use "Governor follows the pool".`
          : `The governor did not change: ${why(failure)}`,
        ...(next ? { next } : {}),
      };
    }
  }
  return { ok: true, text: input.done, ...(next ? { next } : {}) };
}
