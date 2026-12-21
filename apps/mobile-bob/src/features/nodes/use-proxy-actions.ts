import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ProxyControlAction } from "@bob/ws";

import { rpc } from "~/utils/api";

/**
 * The proxy's per-account buttons (proxyControl.set). The proxy's answer
 * arrives over the gateway socket (useGateway's lastProxyResult) and the
 * runner pushes a fresh snapshot right after; this only tracks the send.
 * Shared by the Nodes card and the account screen.
 */

export interface ProxyActions {
  send: (action: ProxyControlAction, accountId?: string) => void;
  pending: { action: ProxyControlAction; accountId?: string } | null;
  busy: boolean;
  /** The send itself failed (the proxy never saw it). */
  sendError: string | null;
}

export function proxyRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function useProxyActions(workspaceId: string | null | undefined): ProxyActions {
  const [pending, setPending] = useState<ProxyActions["pending"]>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const mutation = useMutation(rpc("proxyControl.set").mutationOptions({}));

  const send = (action: ProxyControlAction, accountId?: string) => {
    if (!workspaceId) return;
    setPending({ action, accountId });
    setSendError(null);
    mutation.mutate(
      {
        workspaceId,
        requestId: proxyRequestId(),
        action,
        ...(accountId ? { accountId } : {}),
      },
      {
        onError: (error) => setSendError(error.message),
        onSettled: () => setPending(null),
      },
    );
  };

  return { send, pending, busy: pending !== null && mutation.isPending, sendError };
}
