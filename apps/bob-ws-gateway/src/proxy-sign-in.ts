/**
 * Validation for /internal/proxy-sign-in. Each step names only what it needs,
 * so a malformed request is refused here instead of reaching the daemon.
 */

import type { ProxySignInStep, ServerProxySignIn } from "./protocol.js";

const STEPS: readonly ProxySignInStep[] = ["start", "status", "complete", "cancel"];

const MAX_ID = 256;
const MAX_STATE = 512;
const MAX_REDIRECT = 4096;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

export function parseProxySignInBody(
  body: Record<string, unknown> | null | undefined,
): { workspaceId: string; message: ServerProxySignIn } | { error: string } {
  const workspaceId = text(body?.workspaceId, MAX_ID);
  const requestId = text(body?.requestId, 64);
  if (!workspaceId || !requestId) return { error: "Missing workspaceId or requestId" };
  const step = STEPS.find((s) => s === body?.step);
  if (!step) return { error: "Unknown step" };

  const message: ServerProxySignIn = { type: "proxy_sign_in", requestId, step };
  if (step === "start") {
    const provider = text(body?.provider, 64);
    const accountId = text(body?.accountId, MAX_ID);
    if (!provider && !accountId) return { error: "start needs a provider or an accountId" };
    if (provider) message.provider = provider;
    if (accountId) message.accountId = accountId;
    return { workspaceId, message };
  }

  const state = text(body?.state, MAX_STATE);
  if (!state) return { error: "state is required for this step" };
  message.state = state;
  if (step === "complete") {
    const redirectUrl = text(body?.redirectUrl, MAX_REDIRECT);
    if (!redirectUrl) return { error: "redirectUrl is required to complete a sign-in" };
    message.redirectUrl = redirectUrl;
  }
  return { workspaceId, message };
}
