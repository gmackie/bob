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
  clientPoolsToProxy,
  isProxyManageAction,
  parseClientPoolsDocument,
  parseCreditHistory,
  parseCredentialModels,
  parseProxyManageParams,
  parseQuotaPage,
  parseResetCredits,
  PROXY_MANAGE_ACCOUNT_ACTIONS,
  PROXY_MANAGE_MUTATIONS,
  PROXY_SIGN_IN_PROVIDERS,
  type ProxyAccountWire,
  type ProxyControlAction,
  type ProxyCredentialFieldsPatch,
  type ProxyLogsWire,
  type ProxyManageData,
  type ProxyRoutingWire,
  type ProxySignInWire,
  type ServerProxyManage,
  type ServerProxySignIn,
} from "@bob/ws";

import {
  codexResetCreditCall,
  describeManagementStatus,
  managementFetch,
  managementUrl,
  MANAGEMENT_PATHS,
  ROUTING_CONFIG_PATHS,
  routingConfigPath,
  type CodexResetCreditEndpoint,
  ROUTING_ETAG_PATHS,
} from "./proxy-management";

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
type ManageOutcome = Outcome & { conflict?: boolean; etag?: string; data?: ProxyManageData };
type ManageRequest = Pick<ServerProxyManage, "accountId"> & { action: unknown; params?: unknown };
type JsonAnswer = { ok: true; status: number; body: unknown; etag?: string } | { ok: false; detail: string };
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
   * Owner-only management beyond the account buttons (proxy_manage). The
   * action name picks one fixed management call; the parameters are checked
   * again here, the last stop before the proxy. Answered privately, and a
   * successful change is followed by a fresh snapshot.
   */
  async manage(requestId: string, request: ManageRequest): Promise<void> {
    let result: ManageOutcome;
    try {
      result = await this.performManage(request);
    } catch (error) {
      result = { ok: false, detail: `proxy management failed: ${redactDetail(error instanceof Error ? error.message : "unknown error")}` };
    }
    this.opts.send({ type: "proxy_manage_result", requestId, ...result });
    if (result.ok && isProxyManageAction(request.action) && PROXY_MANAGE_MUTATIONS.has(request.action)) {
      try {
        await this.opts.refreshSnapshot();
      } catch {
        // The change shows with the next heartbeat instead.
      }
    }
  }

  private async performManage(request: ManageRequest): Promise<ManageOutcome> {
    if (!isProxyManageAction(request.action)) return { ok: false, detail: `unknown proxy action ${String(request.action)}` };
    const action = request.action;
    if (!this.opts.managementKey) return { ok: false, detail: NO_KEY_DETAIL };
    const parsed = parseProxyManageParams(action, request.params);
    if (!parsed.ok) return { ok: false, detail: parsed.error };
    const params = parsed.value;

    let account: ProxyAccountWire | undefined;
    if (PROXY_MANAGE_ACCOUNT_ACTIONS.has(action)) {
      account = request.accountId ? this.opts.accounts().find((a) => a.id === request.accountId) : undefined;
      if (!account) return { ok: false, detail: `unknown account ${String(request.accountId ?? "")}`.trim() };
    }

    switch (action) {
      case "credential_fields_set": {
        // The fields route addresses a credential by file name.
        const name = account?.ref?.name;
        if (!name) return { ok: false, detail: "the proxy reported no credential file for this account" };
        const answer = await this.managementJson("PATCH", MANAGEMENT_PATHS.credentialsFields, { body: { name, ...fieldsForProxy(params.fields ?? {}) } });
        return answer.ok ? statusOutcome(answer, "change routing fields") : answer;
      }
      case "credential_models": {
        const name = account?.ref?.name;
        if (!name) return { ok: false, detail: "the proxy reported no credential file for this account" };
        const answer = await this.managementJson("GET", MANAGEMENT_PATHS.credentialsModels, { query: { name } });
        if (!answer.ok) return answer;
        if (answer.status >= 300) return statusOutcome(answer, "list an account's models");
        const models = parseCredentialModels(answer.body);
        return models ? { ok: true, data: { kind: "models", models } } : { ok: false, detail: "the proxy answered with an unreadable model list" };
      }
      case "client_pools_get":
      case "client_pools_set": {
        const answer =
          action === "client_pools_get"
            ? await this.managementJson("GET", MANAGEMENT_PATHS.clientPools)
            : await this.managementJson("PUT", MANAGEMENT_PATHS.clientPools, { body: clientPoolsToProxy(params.pools ?? []), ifMatch: params.etag });
        if (!answer.ok) return answer;
        const doc = parseClientPoolsDocument(answer.body);
        if (answer.status === 412) {
          return { ok: false, conflict: true, detail: "the pools changed since you read them; reload and try again", ...(answer.etag ? { etag: answer.etag } : {}), ...(doc ? { data: { kind: "client_pools", ...doc } } : {}) };
        }
        if (answer.status >= 300) return statusOutcome(answer, "manage client pools");
        if (!doc) return { ok: false, detail: "the proxy answered with an unreadable pools document" };
        return { ok: true, ...(answer.etag ? { etag: answer.etag } : {}), data: { kind: "client_pools", ...doc } };
      }
      case "routing_get":
        return this.readRouting();
      case "routing_set": {
        const change = params.routing;
        const path = change ? routingConfigPath(change.field) : undefined;
        if (!change || !path) return { ok: false, detail: "that routing setting cannot be changed from Bob" };
        const answer = await this.managementJson("PUT", path, { body: change.value, ifMatch: params.etag });
        if (!answer.ok) return answer;
        if (answer.status === 412) {
          const current = await this.readRouting();
          return { ...current, ok: false, conflict: true, detail: "the proxy config changed since you read it; reload and try again" };
        }
        if (answer.status >= 300) return statusOutcome(answer, "change routing");
        return this.readRouting();
      }
      case "session_affinity_release": {
        const authIndex = account?.ref?.authIndex;
        const name = account?.ref?.name;
        const query = authIndex ? { auth_index: authIndex } : name ? { name } : undefined;
        if (!query) return { ok: false, detail: "the proxy reported no management handle for this account" };
        const answer = await this.managementJson("DELETE", MANAGEMENT_PATHS.sessionAffinity, { query });
        if (!answer.ok) return answer;
        if (answer.status >= 300) return statusOutcome(answer, "release session bindings");
        const removed = typeof (answer.body as { removed?: unknown } | null)?.removed === "number" ? ((answer.body as { removed: number }).removed) : null;
        return { ok: true, data: { kind: "session_affinity", removed } };
      }
      case "quota_history": {
        const answer = await this.managementJson("GET", MANAGEMENT_PATHS.quotaHistory, {
          query: { since: params.since, auth_index: params.authIndex, cursor: params.cursor, limit: params.limit },
        });
        if (!answer.ok) return answer;
        if (answer.status >= 300) return statusOutcome(answer, "serve quota history");
        const page = parseQuotaPage(answer.body);
        return page ? { ok: true, data: { kind: "quota_history", ...page } } : { ok: false, detail: "the proxy answered with an unreadable quota page" };
      }
      case "credit_history": {
        const answer = await this.managementJson("GET", MANAGEMENT_PATHS.creditHistory, { query: { auth_index: params.authIndex } });
        if (!answer.ok) return answer;
        if (answer.status >= 300) return statusOutcome(answer, "serve credit history");
        const credits = parseCreditHistory(answer.body);
        return credits ? { ok: true, data: { kind: "credit_history", credits } } : { ok: false, detail: "the proxy answered with unreadable credit history" };
      }
      case "reset_credits_list":
      case "reset_credit_redeem":
        return this.codexResetCredits(action === "reset_credits_list" ? "list" : "redeem", account);
      default:
        return { ok: false, detail: `unknown proxy action ${String(action)}` };
    }
  }

  private async readRouting(): Promise<ManageOutcome> {
    const fields = Object.keys(ROUTING_CONFIG_PATHS) as Array<keyof typeof ROUTING_CONFIG_PATHS>;
    const answers = await Promise.all(fields.map((field) => this.managementJson("GET", ROUTING_CONFIG_PATHS[field])));
    const routing: ProxyRoutingWire = { strategy: null, sessionAffinity: null, sessionAffinityTtl: null };
    let etag: string | undefined;
    for (const [index, answer] of answers.entries()) {
      if (!answer.ok) return answer;
      // An unset field reads as 404 not_found: the proxy's default applies.
      if (answer.status === 404) {
        etag ??= answer.etag;
        continue;
      }
      if (answer.status >= 300) return statusOutcome(answer, "read routing settings");
      etag = answer.etag ?? etag;
      const value = answer.body;
      switch (fields[index]) {
        case "strategy":
          routing.strategy = typeof value === "string" && value.length <= 40 ? value : null;
          break;
        case "sessionAffinity":
          routing.sessionAffinity = typeof value === "boolean" ? value : null;
          break;
        case "sessionAffinityTtl":
          routing.sessionAffinityTtl = typeof value === "string" && value.length <= 20 ? value : null;
          break;
      }
    }
    // Every field unset (the proxy's defaults): no answer carried an ETag, and
    // without one Bob could never write the first setting.
    for (const path of ROUTING_ETAG_PATHS) {
      if (etag) break;
      const answer = await this.managementJson("GET", path);
      if (answer.ok && answer.status < 300) etag = answer.etag;
    }
    return { ok: true, ...(etag ? { etag } : {}), data: { kind: "routing", ...routing } };
  }

  /**
   * Codex reset credits go through the proxy's api-call route, which sends the
   * account's own token upstream. Only the two fixed endpoints in
   * proxy-management.ts are ever named; redeeming is manual only.
   */
  private async codexResetCredits(endpoint: CodexResetCreditEndpoint, account: ProxyAccountWire | undefined): Promise<ManageOutcome> {
    if (!account || account.provider !== "codex") return { ok: false, detail: "reset credits exist for Codex accounts only" };
    const authIndex = account.ref?.authIndex;
    if (!authIndex) return { ok: false, detail: "the proxy reported no auth_index for this account" };
    const chatgptAccountId = await this.chatgptAccountId(authIndex);
    const answer = await this.managementJson("POST", MANAGEMENT_PATHS.apiCall, { body: codexResetCreditCall(endpoint, { authIndex, ...(chatgptAccountId ? { chatgptAccountId } : {}) }) });
    if (!answer.ok) return answer;
    if (answer.status >= 300) return statusOutcome(answer, "make upstream calls");
    const call = answer.body as { status_code?: unknown; body?: unknown } | null;
    const upstream = typeof call?.status_code === "number" ? call.status_code : 0;
    if (upstream < 200 || upstream >= 300) return { ok: false, detail: `Codex answered HTTP ${upstream || "?"}` };
    if (endpoint === "redeem") return { ok: true, data: { kind: "reset_credit_redeemed", status: upstream } };
    let payload: unknown;
    try {
      payload = typeof call?.body === "string" ? JSON.parse(call.body) : call?.body;
    } catch {
      payload = undefined;
    }
    const credits = parseResetCredits(payload);
    return credits ? { ok: true, data: { kind: "reset_credits", ...credits } } : { ok: false, detail: "Codex answered with an unreadable credit list" };
  }

  /** The ChatGPT account id from the account's id-token claims; an identifier, not a secret. */
  private async chatgptAccountId(authIndex: string): Promise<string | undefined> {
    const answer = await this.managementJson("GET", MANAGEMENT_PATHS.credentials);
    if (!answer.ok || answer.status >= 300) return undefined;
    const body = answer.body as { files?: unknown } | unknown[] | null;
    const files = Array.isArray(body) ? body : Array.isArray((body as { files?: unknown })?.files) ? ((body as { files: unknown[] }).files) : [];
    for (const file of files) {
      const entry = file as { auth_index?: unknown; id_token?: { chatgpt_account_id?: unknown } } | null;
      if (entry?.auth_index !== authIndex) continue;
      const id = entry.id_token?.chatgpt_account_id;
      return typeof id === "string" ? id : undefined;
    }
    return undefined;
  }

  private async managementJson(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    options: { query?: Record<string, string | number | undefined>; body?: unknown; ifMatch?: string } = {},
  ): Promise<JsonAnswer> {
    let response: Response;
    try {
      response = await managementFetch({
        baseUrl: this.base,
        managementKey: this.opts.managementKey ?? "",
        method,
        path,
        ...(options.query ? { query: options.query } : {}),
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.ifMatch ? { ifMatch: options.ifMatch } : {}),
        fetch: this.doFetch,
        timeoutMs: CONTROL_TIMEOUT_MS,
      });
    } catch (error) {
      return { ok: false, detail: `proxy unreachable: ${redactDetail(error instanceof Error ? error.message : "request failed")}` };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    const etag = response.headers.get("etag")?.trim();
    return { ok: true, status: response.status, body, ...(etag && etag.length <= 200 ? { etag } : {}) };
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

/** The fields patch body as the proxy names them. Only these five ever leave Bob. */
function fieldsForProxy(fields: ProxyCredentialFieldsPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields.priority !== undefined) out.priority = fields.priority;
  if (fields.weight !== undefined) out.weight = fields.weight;
  if (fields.note !== undefined) out.note = fields.note;
  if (fields.excludedModels !== undefined) out.excluded_models = fields.excludedModels;
  if (fields.disableCooling !== undefined) out.disable_cooling = fields.disableCooling;
  return out;
}

/** A management answer as ok, or as the proxy's own redacted reason. */
function statusOutcome(answer: { status: number; body: unknown }, feature: string): ManageOutcome {
  if (answer.status < 300) return { ok: true };
  const body = answer.body as { error?: unknown; details?: unknown } | null;
  const reason = typeof body?.error === "string" && body.error.trim() ? body.error.trim() : undefined;
  const details = Array.isArray(body?.details) ? body.details.filter((d): d is string => typeof d === "string").slice(0, 10) : [];
  if (!reason && answer.status === 404) return { ok: false, detail: describeManagementStatus(404, feature) };
  if (!reason) return { ok: false, detail: describeManagementStatus(answer.status) };
  const text = details.length ? `${reason}: ${details.join("; ")}` : reason;
  return { ok: false, detail: `proxy answered HTTP ${answer.status}: ${redactDetail(text)}` };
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
