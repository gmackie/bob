import { useCallback, useEffect, useReducer, useRef } from "react";
import { useMutation } from "@tanstack/react-query";
import { PROXY_SIGN_IN_POLL_MS, reduceProxySignIn, type ProxySignInPhase } from "@bob/ws";

import { rpc } from "~/utils/api";

/**
 * Drives one proxy sign-in from the phone: start it, poll until the proxy
 * saves the account, hand over a pasted redirect, or cancel. Same reducer as
 * the web node page (@bob/ws), so both walk through the same states.
 *
 * Each step is one `proxyControl.signIn` call whose answer comes back in the
 * response, never on the workspace socket: `start` carries the sign-in URL.
 */

export interface ProxySignInControls {
  phase: ProxySignInPhase;
  start: (target: { provider: string; accountId?: string }) => void;
  submitRedirect: (url: string) => void;
  cancel: () => void;
  dismiss: () => void;
}

type StepInput =
  | { step: "start"; provider?: string; accountId?: string }
  | { step: "status"; state: string }
  | { step: "complete"; state: string; redirectUrl: string }
  | { step: "cancel"; state: string };

function requestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function useProxySignIn(workspaceId: string | null | undefined): ProxySignInControls {
  const { mutateAsync } = useMutation(rpc("proxyControl.signIn").mutationOptions({}));
  const [phase, dispatch] = useReducer(reduceProxySignIn, { kind: "idle" } as ProxySignInPhase);
  const inFlight = useRef(false);

  const call = useCallback(
    async (input: StepInput) => {
      if (!workspaceId) return;
      inFlight.current = true;
      try {
        const result = await mutateAsync({ workspaceId, requestId: requestId(), ...input });
        dispatch({ type: "result", ok: result.ok, signIn: result.signIn, detail: result.detail });
      } catch (error) {
        dispatch({ type: "failed", detail: error instanceof Error ? error.message : "request failed" });
      } finally {
        inFlight.current = false;
      }
    },
    [mutateAsync, workspaceId],
  );

  const waitingState = phase.kind === "waiting" ? phase.state : null;
  useEffect(() => {
    if (!waitingState) return;
    const timer = setInterval(() => {
      if (!inFlight.current) void call({ step: "status", state: waitingState });
    }, PROXY_SIGN_IN_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingState, call]);

  const start = useCallback(
    (target: { provider: string; accountId?: string }) => {
      dispatch({ type: "start", provider: target.provider, ...(target.accountId ? { accountId: target.accountId } : {}) });
      void call(target.accountId ? { step: "start", accountId: target.accountId } : { step: "start", provider: target.provider });
    },
    [call],
  );

  const submitRedirect = useCallback(
    (url: string) => {
      if (phase.kind !== "waiting" || !url.trim()) return;
      dispatch({ type: "submit" });
      void call({ step: "complete", state: phase.state, redirectUrl: url.trim() });
    },
    [call, phase],
  );

  const cancel = useCallback(() => {
    if (phase.kind === "waiting") void call({ step: "cancel", state: phase.state });
    else dispatch({ type: "reset" });
  }, [call, phase]);

  const dismiss = useCallback(() => dispatch({ type: "reset" }), []);

  return { phase, start, submitRedirect, cancel, dismiss };
}
