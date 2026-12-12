import { currentPipeline, publishedHead } from "@bob/sdlc-view";
import type { Session } from "./session";

export interface DeliveryPin {
  itemId: string;
  attemptId: string;
  sha: string;
  seconds: number;
}

// Observe only. A zero exit means we received data, even when a build failed.
// Never print the workspace snapshot, T3 tail, or any command result.
export function watchDelivery(
  session: Pick<Session, "start" | "stop" | "subscribe" | "watch">,
  pin: DeliveryPin,
  write: (line: string) => void,
): Promise<number> {
  return new Promise((resolve) => {
    let last: string | undefined;
    const timer = setTimeout(() => stop(last ? 0 : 2), pin.seconds * 1000);
    function stop(code: number) {
      clearTimeout(timer);
      unsubscribe();
      session.stop();
      resolve(code);
    }
    const unsubscribe = session.subscribe(({ connection, view, attempt }) => {
      if (connection === "auth-failed") return stop(1);
      if (connection !== "live" || !view.epoch || view.needsResync) return;
      const item = view.items[pin.itemId];
      if (!item || item.execution?.attemptId !== pin.attemptId || publishedHead(item) !== pin.sha)
        return stop(3);
      const pipeline = currentPipeline(item, attempt.pipelines?.[pin.itemId]);
      if (!pipeline) return;
      const line = JSON.stringify(pipeline);
      if (line !== last) {
        last = line;
        write(line);
      }
    });
    session.watch(pin.itemId);
    session.start();
  });
}
