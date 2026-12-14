import { randomUUID } from "node:crypto";
import { publicPipeline } from "@bob/events";
import type { PipelineMessage } from "@bob/sdlc-view";
import { z } from "zod";
import type { PipelineEnv } from "./pipeline";

type Send = (url: string, init: RequestInit) => Promise<Response>;

type Delivery = {
  id: string;
  body: string;
  accepted: boolean;
  pending?: Promise<void>;
};

const keys = z.record(z.string(), z.string());

/** These credentials grant only write access to one configured source. */
function destinations(env: PipelineEnv) {
  const endpoints = new Map<string, { url: string; token: string }>();
  const origin = env.SDLC_EVENT_ORIGIN;

  if (!origin || !env.SDLC_EVENT_WRITER_KEYS) return endpoints;

  try {
    const url = new URL(origin);

    if (url.protocol !== "https:" || origin !== url.origin) return endpoints;

    const writers = keys.parse(JSON.parse(env.SDLC_EVENT_WRITER_KEYS));
    const runners = keys.parse(JSON.parse(env.SDLC_VERIFY_STREAM_KEYS ?? "{}"));

    const reserved = new Set([
      env.SDLC_EDGE_INGEST_TOKEN, env.SDLC_VERIFY_TOKEN, env.SDLC_RUNWAY_TOKEN,
      env.SDLC_RUNWAY_GATEKEEPER_TOKEN, env.FG_API_TOKEN, env.BOB_FORGEJO_TOKEN,
      ...Object.values(runners),
    ]);

    for (const [source, token] of Object.entries(writers)) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(source) || !/^[a-zA-Z0-9._~+/-]{32,512}={0,2}$/.test(token) ||
        reserved.has(token)) return new Map<string, { url: string; token: string }>();

      reserved.add(token);
      endpoints.set(source, { url: origin + "/api/v1/adlc/events/sources/" + source, token });
    }
  } catch {
    endpoints.clear();
  }

  return endpoints;
}

function recordFor(message: PipelineMessage, workspaceId: string) {
  const { itemId, attemptId, sha, flights, reports, output } = publicPipeline(message);

  return {
    type: "pipeline", workspaceId, itemId, attemptId, sha, flights, reports,
    output: output.map(row => ({ ...row, lines: [] })),
  };
}

/** One observation per change, independent of how many sockets share the watch.
 * Retrying the current observation keeps its ID. A -> B -> A gets three IDs. */
export function pipelinePublisher(env: PipelineEnv, send: Send) {
  const routes = destinations(env);
  const latest = new Map<string, Delivery>();
  let pending = 0;

  return (source: string, message: PipelineMessage, current: () => boolean) => {
    const route = routes.get(source);

    if (!route || !env.SDLC_EDGE_WORKSPACE_ID || pending >= 128) return;

    let record;

    try {
      record = recordFor(message, env.SDLC_EDGE_WORKSPACE_ID);
    } catch {
      // The feed has stricter field bounds than the private inspector.
      return;
    }

    const key = JSON.stringify([source, message.itemId]);
    const previous = latest.get(key);
    const body = JSON.stringify(record);
    const same = previous?.body === body;

    if (same && (previous.pending || previous.accepted)) return;

    if (!previous && latest.size >= 128) {
      for (const [id, entry] of latest) {
        if (!entry.pending) {
          latest.delete(id);
          break;
        }
      }
    }

    const next: Delivery = { body, accepted: false, id: same ? previous.id : randomUUID() };

    latest.set(key, next);
    pending++;

    // Keep receipt order per item. A slow feed must not delay socket fan-out.
    next.pending = (previous?.pending ?? Promise.resolve()).then(async () => {
      if (!current()) return;

      const response = await send(route.url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
        headers: { authorization: "Bearer " + route.token, "content-type": "application/json" },
        body: JSON.stringify({ id: next.id, record }),
      });

      next.accepted = response.ok;
      await response.body?.cancel();
    }).catch(() => {
      // An identical observation on the next poll will retry an unacknowledged write.
    }).finally(() => {
      delete next.pending;
      pending--;
    });

    return next.pending;
  };
}
