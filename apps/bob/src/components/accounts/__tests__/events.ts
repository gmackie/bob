import type { AccountEventWire } from "../accounts-model";
import { IDX_A, iso } from "./fixtures";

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
