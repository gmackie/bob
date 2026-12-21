import type { AccountEventWire } from "../accounts-model.js";
import { IDX_A, iso } from "./fixtures.js";

export const event = (over: Partial<AccountEventWire>): AccountEventWire => ({
  id: 1,
  accountId: "claude-a.json",
  authIndex: IDX_A,
  provider: "claude",
  kind: "control",
  actor: "user-1",
  before: null,
  after: null,
  detail: null,
  occurredAt: iso(-60_000),
  ...over,
});
