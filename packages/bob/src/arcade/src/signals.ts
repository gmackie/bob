// Only the action and its target travel to the stage. Provider ids and Verify text stay in the observer.
import type { PipelineMessage } from "@bob/sdlc-view";
import type { Pilot, Role } from "./entities";

export interface Cue {
  source: "ADLC" | "Kanbanger" | "Runway" | "Verify";
  itemId?: string;
  issueId?: string;
  role?: Role;
  label: string;
  effect: "launch" | "card" | "forge" | "scan" | "clear" | "alert";
}

export type Signal = Cue & { at: number };

export const signalLife = 3400;

export function recordSignals(before: readonly Signal[], changes: Cue[], at = Date.now()): readonly Signal[] {
  if (!changes.length) return before;

  return [...before.filter(s => at - s.at < signalLife), ...changes.map(c => ({ ...c, at }))].slice(-96);
}

interface Item {
  itemId: string;
  resourceVersion: number;
  state: string;
  checkpoint?: string;
  agentRun?: { checkpoint?: string | null } | null;
  stage?: string;
  currentAttemptId?: string | null;
  execution?: { attemptId: string } | null;
  release?: { attemptId: string; stage: string } | null;
}

interface Card {
  id: string;
  key: string;
  version: number;
  state?: { name: string };
  pr?: { state: string; checks: string | null } | null;
}

function stage(item: Item | undefined) {
  const attempt = item?.currentAttemptId ?? item?.execution?.attemptId;

  return item?.stage ?? (!attempt || attempt === item?.release?.attemptId ? item?.release?.stage : undefined);
}

function action(status: string, fallback: Cue["effect"]): Cue["effect"] {
  if (/^(failed|failure|fail|blocked|interrupted|waiting-input|checks-failed|error|cancelled)$/.test(status)) return "alert";

  if (/^(passed|pass|success|succeeded|completed|merged|production-verified)$/.test(status)) return "clear";

  return fallback;
}

// Call only on a contiguous delta. Snapshot, gap and replay handling belongs to the socket reducer.
export function boardChanges(frame: { items?: Item[]; issues?: Card[]; issuesRemoved?: string[] },
  item: (id: string) => Item | undefined, issue: (id: string) => Card | undefined) {
  const changes: Cue[] = [];

  for (const next of frame.items ?? []) {
    const old = item(next.itemId);

    if (old && old.resourceVersion >= next.resourceVersion) continue;

    const release = stage(next);
    const checkpoint = next.checkpoint ?? next.agentRun?.checkpoint;
    const changed = checkpoint !== (old?.checkpoint ?? old?.agentRun?.checkpoint);

    const status = release && release !== stage(old) ? release : next.state !== old?.state ? next.state
      : changed && checkpoint && ["checkout", "working", "verifying", "failed", "succeeded"].includes(checkpoint) ? checkpoint : null;

    if (status) changes.push({ itemId: next.itemId, source: "ADLC", label: status.replaceAll("-", " "), effect: action(status, "launch") });
  }

  for (const next of frame.issues ?? []) {
    const old = issue(next.id);

    if (old && old.version >= next.version) continue;

    const status = !old ? "added" : next.state?.name !== old.state?.name ? next.state?.name
      : next.pr?.state !== old.pr?.state ? next.pr?.state : next.pr?.checks !== old.pr?.checks ? next.pr?.checks : null;

    if (status) changes.push({ issueId: next.id, source: "Kanbanger", label: next.key + " · " + status, effect: action(status, "card") });
  }

  for (const id of frame.issuesRemoved ?? []) {
    const old = issue(id);

    if (old) changes.push({ issueId: id, source: "Kanbanger", label: old.key + " · left board", effect: "card" });
  }

  return changes;
}

type Observations = Map<string, { status: string; seq: number }>;

const statuses = new Set(["running", "queued", "succeeded", "passed", "failed", "cancelled", "pending", "skipped", "interrupted", "finished", "success", "failure", "completed", "blocked", "error", "pass", "fail"]);

// A first read establishes a baseline. Keep a high-water mark per output stream, even across partial reads.
export function observePipeline(before: Observations | undefined, frame: PipelineMessage) {
  const seen: Observations = new Map(before);
  const changes: Cue[] = [];

  function update(key: string[], state: string, seq: number, source: Cue["source"], name: string,
    effect: Cue["effect"], role?: Role) {
    const id = JSON.stringify(key);
    const old = seen.get(id);

    if (old && (old.seq > seq || old.seq === seq && (old.status === state ||
        key[0] === "output" && old.status !== "running"))) return;

    seen.delete(id);
    seen.set(id, { status: state, seq });

    if (!before) return;

    const status = statuses.has(state) ? state : "updated";

    const cue: Cue = { source, itemId: frame.itemId, label: name + " · " + status, effect: action(status, effect) };

    if (role) cue.role = role;

    changes.push(cue);
  }

  for (const f of frame.flights ?? []) {
    update(["flight", f.id], f.status, 0, "Runway", "Flight", "launch");

    for (const leg of f.legs) {
      const role = leg.kind === "build" ? "Build" : leg.kind === "deploy" ? "Deploy"
        : ["test", "verify", "ci"].includes(leg.kind ?? "") ? "CI" : undefined;

      if (role) update(["leg", f.id, leg.id], leg.status, leg.attempt, "Runway", role,
        role === "Build" ? "forge" : role === "Deploy" ? "launch" : "scan", role);
    }
  }

  for (const out of frame.output ?? []) {
    if (!Number.isSafeInteger(out.sequence) || out.sequence < 0) continue;

    update(["output", out.runId], out.status, out.sequence, "Verify", "Test output #" + out.sequence, "scan", "CI");
  }

  for (const report of frame.reports ?? []) {
    update(["report", report.runId, report.reportId], report.status, report.complete ? 1 : 0, "Verify", "Report", "scan", "CI");
  }

  while (seen.size > 512) seen.delete(seen.keys().next().value!);

  return { seen, changes };
}

export function activeSignals(signals: readonly Signal[], now: number, live: boolean) {
  return live ? signals.filter(s => s.at <= now && now - s.at < signalLife) : [];
}

export function targetSignals(crew: Pilot[], signals: Signal[]) {
  const targets = new Map<string, Signal>();

  for (const s of signals) {
    const members = crew.filter(p => s.itemId ? p.itemId === s.itemId : !!s.issueId && p.issueId === s.issueId);
    const target = members.find(p => p.role === s.role) ?? members.find(p => p.role === "Agent") ?? members[0];

    if (target) targets.set(target.id, s);
  }

  return targets;
}
