import type { Beat } from "./beat";
import type { RecordedBeat } from "./beat-log";
import type { Hud } from "./hud";

export interface ControlRoomFeed {
  agent: Beat | null;
  ci: Beat | null;
  shipment: Beat | null;
  events: RecordedBeat[];
}

export const LIVE_BEAT_MS = 2_200;

/** The log is newest first. A busy terminal must not drown out a CI result from the same frame. */
export function controlRoomFeed(
  recent: readonly RecordedBeat[],
  now: number,
  itemIds?: ReadonlySet<string>,
): ControlRoomFeed {
  const result: ControlRoomFeed = { agent: null, ci: null, shipment: null, events: [] };
  let lastActivity: RecordedBeat | undefined;
  let releaseChecks: Beat | null = null;
  for (const beat of recent) {
    if (itemIds && beat.subject.itemId && !itemIds.has(beat.subject.itemId)) continue;
    if (beat.kind === "agent.activity") lastActivity ??= beat;
    else if (result.events.length < 3) result.events.push(beat);
    const age = now - beat.receivedAt;
    if (age < 0 || age >= LIVE_BEAT_MS) continue;
    switch (beat.kind) {
      case "item.entered":
        if (beat.data?.state === "running") result.agent ??= beat;
        break;
      case "item.advanced":
      case "item.looped":
        if (beat.data?.to === "running") result.agent ??= beat;
        break;
      case "agent.activity":
      case "agent.action":
        result.agent ??= beat;
        break;
      case "ci.phase":
      case "ci.green":
      case "ci.checks":
        result.ci ??= beat;
        break;
      case "release.stage":
        if (beat.data?.to === "deploying" || beat.data?.to === "production-verified")
          result.shipment ??= beat;
        if (beat.data?.to === "checks-running" || beat.data?.to === "checks-failed" || beat.data?.to === "review-ready")
          releaseChecks ??= beat;
        break;
      case "milestone":
        if (beat.data?.milestone === "production-verified") result.shipment ??= beat;
        break;
    }
  }
  // Keep one terminal update visible during a quiet stretch without displacing a nearby outcome.
  const latestEvent = result.events[0];
  if (lastActivity && (!latestEvent || lastActivity.receivedAt - latestEvent.receivedAt >= LIVE_BEAT_MS)) {
    result.events.unshift(lastActivity);
    if (result.events.length > 3) result.events.pop();
  }
  result.ci ??= releaseChecks;
  return result;
}

type ActiveWork = Pick<Hud, "agents" | "pendingChecks" | "deploying">;

export function activeWorkStatus({ agents, pendingChecks, deploying }: ActiveWork) {
  const headline = agents ? `${agents} running agent${agents === 1 ? "" : "s"}` : "No running agents";
  const labels = [];

  if (pendingChecks) labels.push(`${pendingChecks} ${pendingChecks === 1 ? "item" : "items"} with pending checks`);
  if (deploying) labels.push(`${deploying} deploying`);

  return { headline, detail: labels.join(" · ") };
}

export function activeWorkHeadline(work: ActiveWork) {
  const { headline, detail } = activeWorkStatus(work);

  return detail ? `${headline} · ${detail}` : headline;
}

export function feedStatus(status: string, seenAt: number | null, now: number): string {
  if (seenAt === null) return status;
  const seconds = Math.max(0, Math.floor((now - seenAt) / 1_000));
  if (seconds < 1) return `${status} · signal just now`;
  const age = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m`;
  return `${status} · signal ${age} ago`;
}
