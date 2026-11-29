// The Arcade screen's state, without React (BOB-91 / BOB-92), so node tests cover it.
// Beats come from successive SDLC edge views and, between transitions, from the attempt
// detail (tail, CI) the edge sends for watched items; effects are the visible (and felt)
// part of the beats, kept for a short while and then dropped.
import { activityAt, attemptBeats, effectFor, sdlcBeats, WIDE_MIN_WIDTH } from "@bob/arcade";
import type { AttemptDetailLike } from "@bob/arcade";
import type { Beat, BeatLog, Effect, Haptic, Hud } from "@bob/arcade";
import type { EdgeView } from "@bob/sdlc-view";

export function arcadeLayout({ width, height }: { width: number; height: number }, hasSideContent: boolean) {
  const panelWidth = 300;
  return {
    sideWidth: hasSideContent && width >= panelWidth + WIDE_MIN_WIDTH ? panelWidth : 0,
    compact: height > 0 && height < (width > height ? 540 : 420),
  };
}

export function activeWorkHeadline({ agents, pendingChecks, deploying }: Pick<Hud, "agents" | "pendingChecks" | "deploying">) {
  const labels = [];
  if (agents) labels.push(`${agents} agent ${agents === 1 ? "run" : "runs"}`);
  if (pendingChecks) labels.push(`${pendingChecks} ${pendingChecks === 1 ? "item" : "items"} in CI`);
  if (deploying) labels.push(`${deploying} deploying`);
  return labels.join(" · ") || "No active runs";
}

export interface LiveEffect extends Effect {
  born: number;
}

export const EFFECT_TTL_MS = 1_800;
/** More than this many effects at once reads as noise; keep the newest. */
export const MAX_EFFECTS = 24;

const HAPTIC_RANK: Record<Exclude<Haptic, null>, number> = { error: 0, success: 1, warning: 2, light: 3 };

export interface StepResult {
  beats: Beat[];
  effects: LiveEffect[];
  /** At most one haptic per step: the most important one, or null. */
  haptic: Haptic;
  /** Items whose agent produced output in this step (epoch ms): their parcels "type". */
  activity: Record<string, number>;
}

/**
 * Folds raw beats into the screen: new beats into the log (deduped), their effects into
 * the live set, expired effects out, and the one haptic worth playing.
 */
export function stepBeats(log: BeatLog, raw: readonly Beat[], effects: readonly LiveEffect[], now: number, itemIds?: ReadonlySet<string>): StepResult {
  const beats = log.push(raw, now);
  const fresh = beats.flatMap((b) => {
    const e = effectFor(b);
    return e ? [{ ...e, born: now }] : [];
  });
  const live = [...effects.filter((e) => now - e.born < EFFECT_TTL_MS), ...fresh].slice(-MAX_EFFECTS);
  const haptic =
    fresh
      .filter(e => !e.itemId || !itemIds || itemIds.has(e.itemId))
      .map((e) => e.haptic)
      .filter((h): h is Exclude<Haptic, null> => h !== null)
      .sort((a, b) => HAPTIC_RANK[a] - HAPTIC_RANK[b])[0] ?? null;
  return { beats, effects: live, haptic, activity: activityAt(beats, now) };
}

/** Folds one new edge view into the screen (coordinator transitions, releases, milestones). */
export const step = (log: BeatLog, prev: EdgeView, next: EdgeView, effects: readonly LiveEffect[], now: number, itemIds?: ReadonlySet<string>): StepResult =>
  stepBeats(log, sdlcBeats(prev, next, now), effects, now, itemIds);

type Details = Readonly<Record<string, AttemptDetailLike | undefined>>;

/** Folds new attempt detail (tail frames, CI) for watched items into the screen. */
export const stepAttempts = (log: BeatLog, prev: Details, next: Details, issue: (itemId: string) => string | undefined, effects: readonly LiveEffect[], now: number, itemIds?: ReadonlySet<string>): StepResult =>
  stepBeats(log, attemptBeats(prev, next, issue), effects, now, itemIds);

export const expire = (effects: readonly LiveEffect[], now: number) => effects.filter((e) => now - e.born < EFFECT_TTL_MS);

/** CI meter colours by run state. */
export const METER_COLOR = { running: "#6fb4ff", green: "#7dffb0", failed: "#ff6b6b" } as const;

export const TONE_COLOR = {
  good: "#7dffb0",
  info: "#6fb4ff",
  warn: "#ffd27a",
  bad: "#ff6b6b",
} as const;
