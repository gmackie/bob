import { mapLinearStatusToBob } from "./ensureLinearProject.js";

/**
 * Status reconciliation for work items imported from Linear/Kanbanger.
 *
 * The tracker owns the queue; Bob mirrors it. Backlog is the human gate and
 * Todo is auto-executable, so a card moving Backlog→Todo in the tracker must
 * promote the Bob item (and vice versa) or auto-drain starves while the
 * tracker is full of work.
 *
 * Ownership split:
 *  - Tracker owns the *queue* statuses (backlog / todo) and *closure*
 *    (completed / canceled).
 *  - Bob owns the *in-flight* statuses (in_progress / in_review): they are set
 *    by dispatch and the runner relay, and only Bob may move an item in or out
 *    of them — except an external close, which always wins.
 *  - The tracker's `started` never claims work for Bob. Following it would
 *    create in_progress items with no session behind them, which the reaper
 *    cannot recover (the orphan pattern seen in prod). It does take a queued
 *    item off the queue, because someone else is already on it.
 */

const BOB_IN_FLIGHT = new Set(["in_progress", "in_review"]);
const BOB_QUEUE = new Set(["backlog", "todo", "ready", "draft", "done", "cancelled", "canceled", "blocked"]);

/**
 * Given the Bob item's current status and the tracker's current workflow
 * state type, return the status Bob should move to, or `null` for no change.
 */
export function reconcileImportedStatus(
  current: string,
  linearStateType: string,
  opts: { resumesReview?: boolean } = {},
): string | null {
  switch (linearStateType) {
    case "started":
      // A reviewer who requests changes moves the card back to "started" and
      // Bob requeues the item itself: that one is Bob's to run. "ready" is an
      // explicit promotion in Bob, so it stands.
      return current === "todo" && !opts.resumesReview ? "backlog" : null;
    case "completed":
      return current === "done" ? null : "done";
    case "canceled":
    case "cancelled":
      return current === "cancelled" ? null : "cancelled";
    case "backlog":
    case "unstarted": {
      if (BOB_IN_FLIGHT.has(current)) return null;
      if (!BOB_QUEUE.has(current)) return null;
      const target = linearStateType === "backlog" ? "backlog" : "todo";
      return current === target ? null : target;
    }
    default:
      // "triage", unknown: never claim or demote on the tracker's behalf.
      return null;
  }
}

/**
 * Status for an open issue the sync has never seen before.
 *
 * A tracker "started" issue is someone else's work: Bob has no run for it, so
 * importing it as in_progress makes an orphaned claim. The orphan sweep would
 * then move it to todo, push that to the tracker card, and auto-drain would
 * start an agent on it. Backlog is the human gate, so it waits there.
 */
export function importedStatus(linearStateType: string): string {
  return linearStateType === "started" ? "backlog" : mapLinearStatusToBob(linearStateType);
}

/**
 * Status for a known item whose tracker card just changed state (webhook), or
 * `null` to leave it alone.
 *
 * "Started" never claims work for Bob. An item Bob holds is left alone: that
 * includes one handed over for review, which the reviewer bounces back to
 * "started" — the `Changes requested:` comment that accompanies the move is
 * what resumes it (handleCommentCreate). Anything else was started by someone
 * other than Bob, so it leaves the queue instead of being dispatched twice.
 */
export function statusForTrackerChange(
  current: string,
  linearStateType: string,
): string | null {
  if (linearStateType === "started" && BOB_IN_FLIGHT.has(current)) return null;
  return importedStatus(linearStateType);
}
