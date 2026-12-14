/**
 * A 24-hour request sparkline: one bar per hour, Bob's share darker than
 * interactive use. Decorative next to the numbers it summarizes, so it carries
 * a text label for screen readers rather than relying on the shape.
 */

import type { ProviderUsageSeries } from "@bob/ws";

export function UsageSparkline({ series, width = 72, height = 16 }: { series: ProviderUsageSeries; width?: number; height?: number }) {
  const max = Math.max(1, ...series.requests);
  const slot = width / series.requests.length;
  const bar = Math.max(1, slot - 1);
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${series.total} requests in the last 24 hours`}
      data-testid={`usage-sparkline-${series.provider}`}
      className="inline-block align-middle"
    >
      {series.requests.map((total, index) => {
        if (total <= 0) return null;
        const h = Math.max(1, (total / max) * height);
        const bobH = (series.bob[index]! / max) * height;
        const x = index * slot;
        return (
          <g key={index}>
            <rect x={x} y={height - h} width={bar} height={h} className="fill-muted-foreground/30" />
            {bobH > 0 ? <rect x={x} y={height - bobH} width={bar} height={bobH} className="fill-primary" /> : null}
          </g>
        );
      })}
    </svg>
  );
}
