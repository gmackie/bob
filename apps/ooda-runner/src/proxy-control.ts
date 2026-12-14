/**
 * Act on the inference proxy from the UI: refresh, enable, disable, verify,
 * clear the cooldown of, or remove an account; test the connection; and sign
 * an account in.
 *
 * The proxy's management key lives on this host and nowhere else — not in the
 * Bob server, not in a workspace secret, never on the wire. So the runner is
 * the only place that can act on an account. The UI asks over the gateway
 * (proxy_control), the runner answers with proxy_control_result and then
 * pushes a fresh host snapshot so the panel shows what the proxy says now.
 *
 * Sign-in (proxy_sign_in) answers with proxy_sign_in_result, which the gateway
 * hands back to the one request that asked instead of broadcasting it: the
 * sign-in URL is for that person only.
 *
 * Accounts are addressed by the id the runner itself reported in its last
 * heartbeat, and sign-in sessions by the state this runner itself started.
 * Anything else is stale or forged and does not reach the proxy.
 */

import { redactDetail, type ProxyRoute } from "@bob/execution/providers";
import {
  PROXY_SIGN_IN_PROVIDERS,
  type ProxyAccountWire,
  type ProxyControlAction,
  type ProxyLogsWire,
  type ProxySignInWire,
  type ServerProxySignIn,
} from "@bob/ws";

import { describeManagementStatus, managementUrl, MANAGEMENT_PATHS } from "./proxy-management";

const CONTROL_TIMEOUT_MS = 15_000;
/** The proxy expires its own sign-in sessions well inside this; it only bounds the map. */
const SIGN_IN_TTL_MS = 30 * 60_000;
const DEFAULT_LOG_LINES = 100;
const MAX_LOG_LINES = 300;

const ACTIONS: readonly ProxyControlAction[] = [
  "refresh",
  "enable",
  "disable",
  "test",
  "verify",
  "reset_cooldown",
  "remove",
];

export interface ProxyControlOptions {
  route: ProxyRoute;
  /** `CLIPROXY_MANAGEMENT_KEY`; account actions are refused without it. */
  managementKey?: string;
  send: (msg: Record<string, unknown>) => void;
  /** The accounts from the last heartbeat — the only ids the UI may name. */
  accounts: () => readonly ProxyAccountWire[];
  /** Push a fresh host snapshot after an action, whatever its outcome. */
  refreshSnapshot: () => Promise<void>;
  /** Injectable for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
  now?: () => number;
}

type Outcome = { ok: boolean; detail?: string };
type SignInOutcome = Outcome & { signIn?: ProxySignInWire };
type SignInRequest = Pick<ServerProxySignIn, "step" | "provider" | "accountId" | "state" | "redirectUrl">;

interface PendingSignIn {
  provider: string;
  proxyProvider: string;
  startedAt: number;
}

const NO_KEY_DETAIL = "the runner has no CLIPROXY_MANAGEMENT_KEY, so it cannot change accounts on the proxy";

export class ProxyControl {
  private readonly signIns = new Map<string, PendingSignIn>();

  constructor(private readonly opts: ProxyControlOptions) {}

  private get now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private get base(): string {
    return this.opts.route.baseUrl.replace(/\/+$/, "");
  }

  private get doFetch(): typeof fetch {
    return this.opts.fetch ?? fetch;
  }

  async apply(requestId: string, action: ProxyControlAction, accountId?: string): Promise<void> {
    const result = await this.perform(action, accountId);
    this.opts.send({ type: "proxy_control_result", requestId, ...result });
    // Whatever the proxy answered, show what it says now.
    try {
      await this.opts.refreshSnapshot();
    } catch {
      // The result already went out; a failed refresh shows up as a stale snapshot.
    }
  }

  async signIn(requestId: string, request: SignInRequest): Promise<void> {
    let result: SignInOutcome;
    try {
      result = await this.performSignIn(request);
    } catch (error) {
      result = { ok: false, detail: `sign-in failed: ${redactDetail(error instanceof Error ? error.message : "unknown error")}` };
    }
    this.opts.send({ type: "proxy_sign_in_result", requestId, ...result });
    if (result.signIn?.status === "ok") {
      try {
        await this.opts.refreshSnapshot();
      } catch {
        // The new account appears with the next heartbeat instead.
      }
    }
  }

  /**
   * The proxy's recent log lines, redacted here before they leave the host:
   * keys, bearer tokens, emails and IP addresses never reach the wire. Request
   * error logs (full request dumps) stay on the proxy host; only their count
   * is reported.
   */
  async logs(requestId: string, request: { after?: number; limit?: number }): Promise<void> {
    let result: Outcome & { logs?: ProxyLogsWire };
    try {
      result = await this.readLogs(request);
    } catch (error) {
      result = { ok: false, detail: `log read failed: ${redactDetail(error instanceof Error ? error.message : "unknown error")}` };
    }
    this.opts.send({ type: "proxy_logs_result", requestId, ...result });
  }

  private async readLogs(request: { after?: number; limit?: number }): Promise<Outcome & { logs?: ProxyLogsWire }> {
    if (!this.opts.managementKey) return { ok: false, detail: NO_KEY_DETAIL };
    const limit = Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(request.limit ?? DEFAULT_LOG_LINES)));
    const after = typeof request.after === "number" && Number.isFinite(request.after) && request.after > 0 ? Math.floor(request.after) : undefined;
    const auth = { authorization: `Bearer ${this.opts.managementKey}` };
    const [lines, errors] = await Promise.all([
      this.requestJson(managementUrl(this.base, MANAGEMENT_PATHS.logs, { limit, after }), { method: "GET", headers: auth }, "read its logs"),
      this.requestJson(managementUrl(this.base, MANAGEMENT_PATHS.errorLogs), { method: "GET", headers: auth }),
    ]);
    if (!lines.ok) return { ok: false, detail: lines.detail };
    const raw = Array.isArray(lines.body?.lines) ? (lines.body.lines as unknown[]) : [];
    const latest = Number(lines.body?.["latest-timestamp"]);
    const files = errors.ok && Array.isArray(errors.body?.files) ? errors.body.files.length : undefined;
    return {
      ok: true,
      logs: {
        lines: raw
          .filter((line): line is string => typeof line === "string")
          .slice(-limit)
          .map(redactLogLine),
        ...(Number.isFinite(latest) && latest > 0 ? { latest } : {}),
        ...(files !== undefined ? { errorLogCount: files } : {}),
      },
    };
  }

  private headers(): Record<string, string> {
    return { authorization: `Bearer ${this.opts.managementKey}`, "content-type": "application/json" };
  }

  private async perform(action: ProxyControlAction, accountId: string | undefined): Promise<Outcome> {
    if (!ACTIONS.includes(action)) {
      return { ok: false, detail: `unknown proxy action ${String(action)}` };
    }

    if (action === "test") {
      return this.request(`${this.base}/v1/models`, {
        method: "GET",
        headers: { authorization: `Bearer ${this.opts.route.apiKey}` },
      });
    }

    if (!this.opts.managementKey) return { ok: false, detail: NO_KEY_DETAIL };
    const account = accountId ? this.opts.accounts().find((a) => a.id === accountId) : undefined;
    if (!account) {
      return { ok: false, detail: `unknown account ${String(accountId ?? "")}`.trim() };
    }
    // The management API addresses an auth by auth_index or file name; use the
    // most specific handle the proxy gave us.
    const handle = account.ref?.authIndex
      ? { auth_index: account.ref.authIndex }
      : account.ref?.name
        ? { name: account.ref.name }
        : undefined;
    if (!handle) {
      return { ok: false, detail: "the proxy reported no management handle for this account" };
    }

    switch (action) {
      case "refresh":
        return this.request(managementUrl(this.base, MANAGEMENT_PATHS.credentialsRefresh), {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(handle),
        });
      case "verify":
        return this.request(
          managementUrl(this.base, MANAGEMENT_PATHS.credentialsVerify),
          { method: "POST", headers: this.headers(), body: JSON.stringify(handle) },
          "verify accounts",
        );
      case "reset_cooldown": {
        // The cooldown reset takes auth_index only.
        const authIndex = account.ref?.authIndex;
        if (!authIndex) return { ok: false, detail: "the proxy reported no auth_index for this account" };
        return this.request(
          managementUrl(this.base, MANAGEMENT_PATHS.cooldownReset),
          { method: "POST", headers: this.headers(), body: JSON.stringify({ auth_index: authIndex }) },
          "clear cooldowns",
        );
      }
      case "remove": {
        // Deletion is by credential file name only.
        const name = account.ref?.name;
        if (!name) return { ok: false, detail: "the proxy reported no credential file for this account" };
        return this.request(managementUrl(this.base, MANAGEMENT_PATHS.credentials, { name }), {
          method: "DELETE",
          headers: { authorization: `Bearer ${this.opts.managementKey}` },
        });
      }
      default:
        return this.request(managementUrl(this.base, MANAGEMENT_PATHS.credentialsStatus), {
          method: "PATCH",
          headers: this.headers(),
          body: JSON.stringify({ ...handle, disabled: action === "disable" }),
        });
    }
  }

  private pruneSignIns(): void {
    const cutoff = this.now - SIGN_IN_TTL_MS;
    for (const [state, pending] of this.signIns) {
      if (pending.startedAt < cutoff) this.signIns.delete(state);
    }
  }

  private async performSignIn(request: SignInRequest): Promise<SignInOutcome> {
    if (!this.opts.managementKey) return { ok: false, detail: NO_KEY_DETAIL };
    this.pruneSignIns();

    if (request.step === "start") return this.startSignIn(request);

    const state = request.state?.trim();
    const pending = state ? this.signIns.get(state) : undefined;
    if (!state || !pending) {
      return { ok: false, detail: "unknown or expired sign-in; start it again" };
    }

    switch (request.step) {
      case "status": {
        const answer = await this.requestJson(managementUrl(this.base, MANAGEMENT_PATHS.oauthStatus, { state }), {
          method: "GET",
          headers: { authorization: `Bearer ${this.opts.managementKey}` },
        });
        if (!answer.ok) return { ok: false, detail: answer.detail };
        const status = typeof answer.body?.status === "string" ? answer.body.status : "";
        if (status === "wait") {
          return { ok: true, signIn: { step: "status", status: "pending", provider: pending.provider, state } };
        }
        this.signIns.delete(state);
        if (status === "ok") {
          return { ok: true, signIn: { step: "status", status: "ok", provider: pending.provider, state } };
        }
        return {
          ok: true,
          signIn: {
            step: "status",
            status: "error",
            provider: pending.provider,
            state,
            detail: errorText(answer.body) ?? "the proxy reported the sign-in failed",
          },
        };
      }
      case "complete": {
        const redirect = request.redirectUrl?.trim();
        if (!redirect || !isHttpUrl(redirect)) {
          return { ok: false, detail: "paste the full address the sign-in page ended on" };
        }
        const answer = await this.requestJson(managementUrl(this.base, MANAGEMENT_PATHS.oauthCallback), {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ provider: pending.proxyProvider, state, redirect_url: redirect }),
        });
        if (!answer.ok) return { ok: false, detail: answer.detail };
        if (answer.body?.status === "error") {
          return { ok: false, detail: errorText(answer.body) ?? "the proxy rejected that address" };
        }
        // The proxy exchanges the code in the background; status says when it is saved.
        return { ok: true, signIn: { step: "complete", status: "pending", provider: pending.provider, state } };
      }
      case "cancel": {
        this.signIns.delete(state);
        const answer = await this.requestJson(managementUrl(this.base, MANAGEMENT_PATHS.oauthSession, { state }), {
          method: "DELETE",
          headers: { authorization: `Bearer ${this.opts.managementKey}` },
        });
        if (!answer.ok) return { ok: false, detail: answer.detail };
        return { ok: true, signIn: { step: "cancel", status: "cancelled", provider: pending.provider, state } };
      }
      default:
        return { ok: false, detail: `unknown sign-in step ${String(request.step)}` };
    }
  }

  private async startSignIn(request: SignInRequest): Promise<SignInOutcome> {
    let provider = request.provider?.trim() ?? "";
    let authIndex: string | undefined;
    if (request.accountId) {
      const account = this.opts.accounts().find((a) => a.id === request.accountId);
      if (!account) return { ok: false, detail: `unknown account ${request.accountId}` };
      authIndex = account.ref?.authIndex;
      if (!authIndex) {
        return { ok: false, detail: "the proxy reported no auth_index for this account, so it cannot be signed in again in place" };
      }
      provider = account.provider;
    }
    const proxyProvider = PROXY_SIGN_IN_PROVIDERS[provider];
    if (!proxyProvider) {
      return { ok: false, detail: `Bob cannot sign ${provider || "this provider's"} accounts in to the proxy` };
    }

    const answer = await this.requestJson(managementUrl(this.base, MANAGEMENT_PATHS.oauthAuthUrl), {
      method: "POST",
      headers: this.headers(),
      // auth_index makes the proxy refresh that credential in place and refuse
      // a sign-in as a different account.
      body: JSON.stringify({ provider: proxyProvider, ...(authIndex ? { auth_index: authIndex } : {}) }),
    }, "start sign-ins");
    if (!answer.ok) return { ok: false, detail: answer.detail };
    const body = answer.body ?? {};
    const state = typeof body.state === "string" ? body.state.trim() : "";
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (body.status === "error" || !state || !isHttpUrl(url)) {
      return { ok: false, detail: errorText(body) ?? "the proxy did not return a sign-in address" };
    }
    this.signIns.set(state, { provider, proxyProvider, startedAt: this.now });
    return {
      ok: true,
      signIn: {
        step: "start",
        status: "pending",
        provider,
        state,
        url,
        flow: body.flow === "device" ? "device" : "redirect",
      },
    };
  }

  private async fetchOnce(url: string, init: RequestInit): Promise<Response | Outcome> {
    try {
      return await this.doFetch(url, { ...init, signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) });
    } catch (error) {
      return { ok: false, detail: `proxy unreachable: ${redactDetail(error instanceof Error ? error.message : "request failed")}` };
    }
  }

  private async request(url: string, init: RequestInit, feature?: string): Promise<Outcome> {
    const response = await this.fetchOnce(url, init);
    if (!(response instanceof Response)) return response;
    if (response.ok) return { ok: true };
    let detail = `proxy answered HTTP ${response.status}`;
    let explained = false;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body?.error === "string" && body.error.trim()) {
        detail = `${detail}: ${redactDetail(body.error.trim())}`;
        explained = true;
      }
    } catch {
      // status alone is enough
    }
    // A bare 404 (no JSON error) is a route this proxy does not have.
    if (!explained && response.status === 404 && feature) detail = describeManagementStatus(404, feature);
    return { ok: false, detail };
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    feature?: string,
  ): Promise<{ ok: true; body: Record<string, unknown> | undefined } | { ok: false; detail: string }> {
    const response = await this.fetchOnce(url, init);
    if (!(response instanceof Response)) return { ok: false, detail: response.detail ?? "proxy unreachable" };
    let body: Record<string, unknown> | undefined;
    try {
      const parsed = (await response.json()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      body = undefined;
    }
    if (response.ok) return { ok: true, body };
    const reason = errorText(body);
    if (!reason && response.status === 404 && feature) return { ok: false, detail: describeManagementStatus(404, feature) };
    return { ok: false, detail: reason ? `proxy answered HTTP ${response.status}: ${reason}` : describeManagementStatus(response.status) };
  }
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// Four or more groups, so a clock time (12:34:56) is not mistaken for an address.
const IPV6 = /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi;

/** One proxy log line, safe to show: secrets and identities redacted, addresses masked. */
export function redactLogLine(line: string): string {
  return redactDetail(line.replace(IPV4, "[ip]").replace(IPV6, "[ip]"));
}

function errorText(body: Record<string, unknown> | undefined): string | undefined {
  const raw = body?.error;
  return typeof raw === "string" && raw.trim() ? redactDetail(raw.trim()) : undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}
