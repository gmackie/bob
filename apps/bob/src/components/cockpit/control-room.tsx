"use client";

import { activeWorkHeadline, beatLine, beatTone } from "@bob/arcade";
import type { ControlRoomFeed, Hud } from "@bob/arcade";
import "./control-room.css";

export function ControlRoom({
  feed,
  status,
  live,
  counts,
  today,
  waiting,
}: {
  feed: ControlRoomFeed;
  status: string;
  live: boolean;
  counts: Hud;
  today: number | null;
  waiting: boolean;
}) {
  const ciTone = feed.ci && beatTone(feed.ci);
  const latest = feed.events[0];
  const stats = [
    ["Started", counts.inFlight],
    ["Needs you", counts.needsYou],
    ["Stalled", counts.stalled],
    ["Awaiting production", counts.awaitingProduction],
    ["Shipped", counts.shipped],
    ["Failed", counts.failed],
    ["Shipped today · all projects", today],
  ] as const;
  return (
    <>
      <header className="arcade-marquee">
        <div className="arcade-heading">
          <span className="arcade-connection" data-live={live}>
            {status}
          </span>
          <h2>Bob Arcade</h2>
          {live && <p>{activeWorkHeadline(counts)}</p>}
          <p aria-live="polite">{latest ? beatLine(latest) : null}</p>
        </div>
        <div className="arcade-workshop" aria-hidden="true">
          {live && counts.agents > 0 && <i className="arcade-plate terminal ambient" />}
          {live && counts.pendingChecks > 0 && <i className="arcade-plate rack ambient" />}
          {live && counts.deploying > 0 && <i className="arcade-plate dispatch ambient" />}
          {live && feed.agent && <i key={feed.agent.id} className="arcade-plate terminal" />}
          {live && feed.ci && <i key={feed.ci.id} className="arcade-plate rack" data-tone={ciTone} />}
          {live && feed.shipment && <i key={feed.shipment.id} className="arcade-plate dispatch" />}
        </div>
      </header>
      <dl className="arcade-stats">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{waiting || value === null ? "–" : value}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
