import { meterTone } from "@bob/ws/accounts";
import type { MeterTone, QuotaPoint } from "@bob/ws/accounts";

/**
 * The phone's two charts for a quota window: the last 24 hours and the last
 * week. The web draws one line over a range picked from four; a phone has
 * room for bars, so each bar is the highest reading in its step (an hour, or
 * six hours for the week) and a step with no reading is left empty rather
 * than drawn as zero.
 */

export const PHONE_RANGES = ["24h", "7d"] as const;
export type PhoneRange = (typeof PHONE_RANGES)[number];
export const PHONE_RANGE_LABELS: Record<PhoneRange, string> = { "24h": "24 hours", "7d": "Week" };
export const PHONE_RANGE_PHRASES: Record<PhoneRange, string> = { "24h": "the last 24 hours", "7d": "the last week" };

const STEPS: Record<PhoneRange, { count: number; stepMs: number }> = {
  "24h": { count: 24, stepMs: 3_600_000 },
  "7d": { count: 28, stepMs: 6 * 3_600_000 },
};

export interface QuotaBar {
  key: string;
  /** Highest used % read in this step; null when nothing was read. */
  pct: number | null;
  tone: MeterTone | null;
}

export interface QuotaChart {
  range: PhoneRange;
  title: string;
  bars: QuotaBar[];
  /** "peak 82% · 19 readings", or why there is nothing to draw. */
  caption: string;
  empty: boolean;
}

export function quotaChart(points: readonly QuotaPoint[], range: PhoneRange, now: Date): QuotaChart {
  const { count, stepMs } = STEPS[range];
  const end = now.getTime();
  const start = end - count * stepMs;
  const peaks: Array<number | null> = Array.from({ length: count }, () => null);
  let readings = 0;
  for (const point of points) {
    if (!Number.isFinite(point.t) || point.t <= start || point.t > end) continue;
    const index = Math.min(count - 1, Math.floor((point.t - start) / stepMs));
    const pct = Math.round(Math.min(100, Math.max(0, point.pct)));
    const seen = peaks[index];
    peaks[index] = seen === null || seen === undefined ? pct : Math.max(seen, pct);
    readings += 1;
  }
  const bars = peaks.map((pct, i): QuotaBar => ({
    key: new Date(start + i * stepMs).toISOString(),
    pct: pct ?? null,
    tone: pct === null || pct === undefined ? null : meterTone(pct),
  }));
  const drawn = peaks.filter((p): p is number => typeof p === "number");
  const peak = drawn.length ? Math.max(...drawn) : null;
  return {
    range,
    title: PHONE_RANGE_LABELS[range],
    bars,
    caption: peak === null ? `no readings in ${PHONE_RANGE_PHRASES[range]}` :`peak ${peak}% · ${readings} reading${readings === 1 ? "" : "s"}`,
    empty: peak === null,
  };
}
