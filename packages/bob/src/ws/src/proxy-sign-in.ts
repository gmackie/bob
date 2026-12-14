/**
 * Signing an account in to the inference proxy, as a person goes through it.
 *
 * One reducer for the web Nodes page and the phone, so the two cannot
 * disagree about when a sign-in is still waiting, when a pasted address was
 * refused, or when it is over. The transport is `proxyControl.signIn`: each
 * step is one request whose answer comes back to the caller alone, because the
 * sign-in URL must never be broadcast.
 */

import type { ProxySignInWire } from "./protocol";
import { PROXY_SIGN_IN_PROVIDERS } from "./proxy-health";
import { providerLabel } from "./proxy-panel-model";

/** How often the UI asks whether a sign-in has finished. */
export const PROXY_SIGN_IN_POLL_MS = 3_000;

export function proxySignInProviders(): Array<{ provider: string; label: string }> {
  return Object.keys(PROXY_SIGN_IN_PROVIDERS).map((provider) => ({ provider, label: providerLabel(provider) }));
}

export type ProxySignInPhase =
  | { kind: "idle" }
  | { kind: "starting"; provider: string; accountId?: string }
  | {
      kind: "waiting";
      provider: string;
      accountId?: string;
      state: string;
      url: string;
      flow: "redirect" | "device";
      /** A pasted address is on its way to the proxy. */
      submitting: boolean;
      /** The latest thing worth telling the person: a refused paste, a failed poll. */
      note?: string;
    }
  | { kind: "done"; provider: string; ok: boolean; message: string };

export type ProxySignInEvent =
  | { type: "start"; provider: string; accountId?: string }
  | { type: "submit" }
  | { type: "result"; ok: boolean; signIn?: ProxySignInWire; detail?: string }
  /** The request itself failed (RPC error, gateway down). */
  | { type: "failed"; detail: string }
  | { type: "reset" };

function done(provider: string, ok: boolean, message: string): ProxySignInPhase {
  return { kind: "done", provider, ok, message };
}

export function reduceProxySignIn(phase: ProxySignInPhase, event: ProxySignInEvent): ProxySignInPhase {
  switch (event.type) {
    case "start":
      return { kind: "starting", provider: event.provider, ...(event.accountId ? { accountId: event.accountId } : {}) };
    case "reset":
      return { kind: "idle" };
    case "submit":
      return phase.kind === "waiting" ? { ...phase, submitting: true, note: undefined } : phase;
    case "failed":
      // While waiting, one failed request is not the end of the sign-in.
      if (phase.kind === "waiting") return { ...phase, submitting: false, note: event.detail };
      if (phase.kind === "starting") return done(phase.provider, false, event.detail);
      return phase;
    case "result": {
      if (phase.kind !== "starting" && phase.kind !== "waiting") return phase;
      const label = providerLabel(phase.provider);
      if (!event.ok || !event.signIn) {
        const detail = event.detail ?? "the proxy refused";
        return phase.kind === "waiting" ? { ...phase, submitting: false, note: detail } : done(phase.provider, false, detail);
      }
      const signIn = event.signIn;
      switch (signIn.status) {
        case "pending":
          if (phase.kind === "starting") {
            if (!signIn.state || !signIn.url) return done(phase.provider, false, "the proxy did not return a sign-in address");
            return {
              kind: "waiting",
              provider: phase.provider,
              ...(phase.accountId ? { accountId: phase.accountId } : {}),
              state: signIn.state,
              url: signIn.url,
              flow: signIn.flow ?? "redirect",
              submitting: false,
            };
          }
          return {
            ...phase,
            submitting: false,
            note: signIn.step === "complete" ? "Address accepted. Finishing the sign-in…" : phase.note,
          };
        case "ok":
          return done(phase.provider, true, `${label} account signed in. The proxy serves runs from it now.`);
        case "cancelled":
          return { kind: "idle" };
        default:
          return done(phase.provider, false, signIn.detail ?? `${label} sign-in failed`);
      }
    }
    default:
      return phase;
  }
}

/** What to tell the person while a sign-in is open. */
export function proxySignInInstructions(flow: "redirect" | "device"): string {
  return flow === "device"
    ? "Open the sign-in page and approve the request or enter the code it shows. Bob checks every few seconds."
    : "Open the sign-in page and finish signing in. If your browser ends on a page that will not load, copy that page's full address and paste it below.";
}
