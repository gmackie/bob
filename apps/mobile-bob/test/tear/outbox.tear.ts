import { choice, expect, host, test } from "@anomaly/tear/mbt";

import { OodaConversationOutbox } from "../../src/features/chat/ooda-outbox";

type Action = { op: "flush" | "recover" } | { op: "retry"; id: string };

async function open() {
  let stored: string | null = null;
  let next = 0;
  let time = Date.UTC(2026, 11, 12);
  const server = { online: false, delivered: [] as string[] };
  const outbox = new OodaConversationOutbox({
    storage: {
      getItem: async () => stored,
      setItem: async (_key, value) => {
        stored = value;
      },
    },
    createId: () => String(++next),
    now: () => new Date(time++).toISOString(),
    async appendEvent(input) {
      if (!server.online)
        throw Object.assign(new Error("unavailable"), { status: 503 });
      server.delivered.push(input.idempotencyKey);
      return {
        event: {
          ...input,
          id: "event-" + input.idempotencyKey,
          sequence: String(server.delivered.length),
        },
        replayed: false,
      };
    },
  });

  const conversation = { conversationId: "one", branchId: "main" };
  const first = await outbox.enqueueTurn({ ...conversation, text: "First" });
  const second = await outbox.enqueueTurn({ ...conversation, text: "Second" });
  return { outbox, server, accepted: [first.id, second.id] };
}

type App = Awaited<ReturnType<typeof open>>;

function observe({ outbox, server, accepted }: App) {
  const items = outbox.snapshot();
  return {
    accepted,
    delivered: [...server.delivered],
    pending: items.map((item) => item.id),
    failed: items.find((item) => item.status === "failed")?.id ?? null,
    online: server.online,
  };
}

const chat = host<App, Action, unknown, ReturnType<typeof observe>>({
  open,
  async act({ outbox, server }, action) {
    if (action.op === "recover") server.online = true;
    if (action.op === "retry") await outbox.retry(action.id);
    if (action.op === "flush") {
      return (await outbox.flush()).map(({ item }) => item.id);
    }
    return null;
  },
  observe,
});

export default test<Action, undefined, { chat: typeof chat }>({
  id: "chat-outbox",
  maxSteps: 10,
  concurrency: 2,
  hosts: { chat },
  choices({ snapshots: { chat } }) {
    if (chat.pending.length === 0) return [];
    // Repeated connectivity notifications can trigger overlapping flushes.
    const actions: Action[] = [{ op: "flush" }, { op: "flush" }];
    if (!chat.online) actions.push({ op: "recover" });
    if (chat.failed) actions.push({ op: "retry", id: chat.failed });
    return actions.map((action) => choice(action));
  },
  act(w, action) {
    w.hosts.chat.send(action);
  },
  check({ snapshots: { chat } }) {
    // Every acknowledged turn must be part of the original prefix, exactly once.
    expect([...chat.delivered, ...chat.pending], "conversation-order").toEqual(
      chat.accepted,
    );
  },
});
