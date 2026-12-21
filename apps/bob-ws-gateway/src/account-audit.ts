/**
 * The audit row a proxy control action writes to account history: who did
 * what to which account, the outcome, and for a change the value before
 * (from the last heartbeat) and the value asked for. Proxy-wide changes
 * (pools, routing) are recorded under provider "proxy" with no account.
 */

import type { AccountEventInput } from "@bob/db";

import type { HostSnapshotWire, ProxyManageData, ProxyManageParams } from "./protocol.js";

export interface ControlAuditInput {
  workspaceId: string;
  hostId: string;
  /** The daemon's last heartbeat, to name the account's provider and auth_index. */
  snapshot?: HostSnapshotWire;
  action: string;
  accountId?: string;
  /** The user who acted; null only when nobody could be named. */
  actor: string | null;
  params?: ProxyManageParams;
  ok: boolean;
  detail?: string;
  data?: ProxyManageData;
}

const FIELD_NAMES: Record<string, string> = {
  priority: "priority",
  weight: "weight",
  note: "note",
  excludedModels: "excludedModels",
  disableCooling: "disableCooling",
};

export function controlAuditEvent(input: ControlAuditInput): AccountEventInput {
  const account = input.accountId ? input.snapshot?.proxy?.accounts?.find((a) => a.id === input.accountId) : undefined;
  let before: Record<string, unknown> | null = null;
  const after: Record<string, unknown> = { action: input.action, ok: input.ok };

  if (input.params?.fields) {
    const routing = (account?.routing ?? {}) as Record<string, unknown>;
    before = {};
    for (const key of Object.keys(input.params.fields)) {
      const name = FIELD_NAMES[key];
      if (!name) continue;
      before[name] = routing[name] ?? null;
      after[name] = (input.params.fields as Record<string, unknown>)[key] ?? null;
    }
  }
  if (input.params?.pools) {
    after.pools = input.params.pools.map((pool) => ({ name: pool.name, clients: pool.clients.length, fallback: pool.fallback, providers: pool.providers }));
  }
  if (input.params?.routing) after[input.params.routing.field] = input.params.routing.value;
  if (input.data?.kind === "session_affinity") after.removed = input.data.removed;
  if (input.data?.kind === "reset_credit_redeemed") after.upstreamStatus = input.data.status;
  if (input.action === "enable" || input.action === "disable") before = account ? { status: account.status } : null;

  return {
    workspaceId: input.workspaceId,
    hostId: input.hostId,
    accountId: input.accountId ?? null,
    authIndex: account?.ref?.authIndex ?? null,
    provider: account?.provider ?? (input.accountId ? "unknown" : "proxy"),
    kind: "control",
    actor: input.actor,
    before,
    after,
    detail: input.detail ? input.detail.slice(0, 500) : input.action,
  };
}
