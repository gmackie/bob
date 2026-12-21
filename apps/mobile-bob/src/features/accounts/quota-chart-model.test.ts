import { describe, expect, it } from "vitest";
import { H, NOW } from "@bob/ws/accounts/testing";

import { quotaChart } from "./quota-chart-model";

const at = (offsetMs: number, pct: number) => ({ t: NOW.getTime() + offsetMs, pct });

describe("quotaChart", () => {
  it("draws the last 24 hours as 24 hourly bars, each the highest reading in its hour", () => {
    const chart = quotaChart([at(-30 * 60_000, 40), at(-10 * 60_000, 55), at(-5 * H - 1, 20)], "24h", NOW);
    expect(chart.bars).toHaveLength(24);
    expect(chart.title).toBe("24 hours");
    expect(chart.bars.at(-1)).toMatchObject({ pct: 55, tone: "mid" });
    expect(chart.bars.filter((b) => b.pct !== null)).toHaveLength(2);
    expect(chart.caption).toBe("peak 55% · 3 readings");
    expect(chart.empty).toBe(false);
  });

  it("leaves an hour with no reading empty rather than drawing it as zero", () => {
    const chart = quotaChart([at(-60_000, 10)], "24h", NOW);
    expect(chart.bars[0]).toMatchObject({ pct: null, tone: null });
  });

  it("draws the week as 28 six-hour bars and ignores readings outside it", () => {
    const chart = quotaChart([at(-6 * 24 * H, 90), at(-8 * 24 * H, 99), at(H, 99)], "7d", NOW);
    expect(chart.bars).toHaveLength(28);
    expect(chart.title).toBe("Week");
    expect(chart.bars.filter((b) => b.pct !== null).map((b) => b.pct)).toEqual([90]);
    expect(chart.bars.find((b) => b.pct === 90)?.tone).toBe("hi");
  });

  it("clamps readings to 0–100 and says when there is nothing to draw", () => {
    expect(quotaChart([at(-H, 140)], "24h", NOW).bars.find((b) => b.pct !== null)?.pct).toBe(100);
    const empty = quotaChart([], "7d", NOW);
    expect(empty.empty).toBe(true);
    expect(empty.caption).toBe("no readings in the last week");
  });
});
