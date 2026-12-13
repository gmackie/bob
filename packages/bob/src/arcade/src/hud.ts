import { coordinatedIssueIds, inScope, issueStation, rows } from "@bob/sdlc-view";
import type { EdgeView, Scope } from "@bob/sdlc-view";

import { projectBoard } from "./board";
import { activeOperation } from "./floor";

/** Counts from the current coordinator snapshot and the connected project board. */
export interface Hud {
  /** Items with an agent attempt running right now. */
  agents: number;
  /** Started coordinator and tracker work, including reviews and merged issues. */
  inFlight: number;
  /** Items in CI. */
  ci: number;
  /** Items with checks pending or running. Red checks stay in the CI lane. */
  pendingChecks: number;
  /** Items that need a human (attention needs_human). */
  needsYou: number;
  /** Items that have sat too long in a state the system should leave on its own (BOB-101). */
  stalled: number;
  /** Items the coordinator reports as deploying. */
  deploying: number;
  /** Merged work still waiting for a production result. */
  awaitingProduction: number;
  /** Open tracker issues with a merged PR and no coordinator release status. */
  mergedIssues: number;
  /** Items with verified production delivery in plans still on the floor. */
  shipped: number;
  failed: number;
}

const IN_FLIGHT = new Set(["reserved", "execution-unknown", "running", "waiting-input", "validating", "review", "deploying"]);

/** `now` turns on stall detection; without it `stalled` counts only execution-unknown items. */
export function hud(view: EdgeView, scope: Scope = {}, now?: number): Hud {
  const out: Hud = {
    agents: 0, inFlight: 0, ci: 0, pendingChecks: 0, needsYou: 0, stalled: 0,
    deploying: 0, awaitingProduction: 0, mergedIssues: 0, shipped: 0, failed: 0,
  };
  const itemRows = rows(view, now);
  for (const row of itemRows) {
    if (!inScope(row, scope)) continue;
    const { state: s, release } = row.item;
    const operation = activeOperation(row);

    if (operation === "agent") out.agents++;
    if (IN_FLIGHT.has(s)) out.inFlight++;
    if (s === "validating") {
      out.ci++;

      if (operation === "checks") out.pendingChecks++;
    }
    if (s === "deploying") {
      if (release?.stage === "merged") out.awaitingProduction++;
      else if (operation === "deploy") out.deploying++;
    }

    if (row.item.achievedMilestones.includes("production-verified")) out.shipped++;
    if (s === "failed") out.failed++;
    if (row.attention === "needs_human") out.needsYou++;
    if (row.attention === "stalled") out.stalled++;
  }
  // The project board joins tracked issues to coordinator work and removes duplicates.
  // Repo and startup filters can only be applied to coordinator rows.
  if (now !== undefined && !scope.repoKey && !scope.startupId && Object.keys(view.issues ?? {}).length > 0) {
    const board = projectBoard(view, now);
    out.inFlight = board.started;
    out.ci = board.rows.reduce((sum, row) => sum + row.lanes.ci, 0);
    out.failed = board.failed;
    out.stalled = board.stale;
    const coordinated = coordinatedIssueIds(itemRows);
    for (const issue of Object.values(view.issues)) {
      if (!issue.project || coordinated.has(issue.id)) continue;
      const station = issueStation(issue);

      if (station === "deploy") out.mergedIssues++;
      if (station === "ci" && issue.pr?.checks === "pending") out.pendingChecks++;
    }
  }
  return out;
}
