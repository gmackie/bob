import {
  proxyAnthropicMessagesUrl,
  proxyOpenAiBase,
  resolveHttpInferenceRoute,
  type EnvSource,
  type ProxyRoute,
} from "@gmacko/core/inference-proxy";

import type {
  HostProviderClient,
  HostProviderCompletion,
  HostProviderId,
} from "./host-routing";

export interface HostProviderConfig {
  xaiApiKey?: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  grokModel?: string;
  claudeModel?: string;
  openaiModel?: string;
  /**
   * Inference-proxy routes per provider. A provider with a route goes through
   * the proxy's subscription accounts instead of its metered vendor key, and
   * needs no vendor key at all.
   */
  proxy?: { grok?: ProxyRoute; claude?: ProxyRoute; openai?: ProxyRoute };
}

/** Host-provider config from the environment: vendor keys plus proxy routes. */
export function hostProviderConfigFromEnv(env: EnvSource): HostProviderConfig {
  const text = (value: string | undefined) => value?.trim() || undefined;
  const grok = resolveHttpInferenceRoute("grok", env);
  const claude = resolveHttpInferenceRoute("claude", env);
  const openai = resolveHttpInferenceRoute("openai", env);
  return {
    xaiApiKey: text(env.XAI_API_KEY),
    anthropicApiKey: text(env.ANTHROPIC_API_KEY),
    openaiApiKey: text(env.OPENAI_API_KEY),
    grokModel: text(env.OODA_HOST_GROK_MODEL),
    claudeModel: text(env.OODA_HOST_CLAUDE_MODEL),
    openaiModel: text(env.OODA_HOST_OPENAI_MODEL),
    proxy: { ...(grok ? { grok } : {}), ...(claude ? { claude } : {}), ...(openai ? { openai } : {}) },
  };
}

const NULLABLE_HOST_TEXT = {
  anyOf: [{ type: "string" }, { type: "null" }],
} as const;
const NULLABLE_HOST_TEXT_LIST = {
  anyOf: [
    { type: "array", items: { type: "string" }, maxItems: 20 },
    { type: "null" },
  ],
} as const;
const HOST_PROPOSAL_COMMON_PROPERTIES = {
  description: NULLABLE_HOST_TEXT,
  acceptanceCriteria: {
    type: "array",
    items: { type: "string" },
    minItems: 1,
    maxItems: 20,
  },
  targetRepo: NULLABLE_HOST_TEXT,
  constraints: NULLABLE_HOST_TEXT_LIST,
  nonGoals: NULLABLE_HOST_TEXT_LIST,
  rationale: { type: "string" },
  confidence: { type: "number", minimum: 0, maximum: 1 },
} as const;
const HOST_PROPOSAL_COMMON_REQUIRED = [
  "description",
  "acceptanceCriteria",
  "targetRepo",
  "constraints",
  "nonGoals",
  "rationale",
  "confidence",
] as const;

const OODA_HOST_RESPONSE_FORMAT = {
  type: "json_schema",
  name: "ooda_host_response",
  strict: true,
  schema: {
    type: "object",
    properties: {
      display: { type: "string" },
      speakable: {
        anyOf: [{ type: "string" }, { type: "null" }],
      },
      proposal: {
        anyOf: [
          { type: "null" },
          {
            type: "object",
            properties: {
              kind: { type: "string", const: "bob_task" },
              title: { type: "string" },
              projectId: NULLABLE_HOST_TEXT,
              ...HOST_PROPOSAL_COMMON_PROPERTIES,
            },
            required: [
              "kind",
              "title",
              "projectId",
              ...HOST_PROPOSAL_COMMON_REQUIRED,
            ],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              kind: { type: "string", const: "bob_project" },
              name: { type: "string" },
              tasks: NULLABLE_HOST_TEXT_LIST,
              ...HOST_PROPOSAL_COMMON_PROPERTIES,
            },
            required: [
              "kind",
              "name",
              "tasks",
              ...HOST_PROPOSAL_COMMON_REQUIRED,
            ],
            additionalProperties: false,
          },
        ],
      },
    },
    required: ["display", "speakable", "proposal"],
    additionalProperties: false,
  },
} as const;

function nestedOutputText(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.output_text === "string") return record.output_text;
  if (typeof record.text === "string") return record.text;
  for (const key of ["output", "content"] as const) {
    const child = record[key];
    if (!Array.isArray(child)) continue;
    const text = child
      .map((item) => nestedOutputText(item))
      .filter((item): item is string => Boolean(item))
      .join("");
    if (text) return text;
  }
  return undefined;
}

async function responseJson(
  response: Response,
): Promise<Record<string, unknown>> {
  if (!response.ok) throw new Error("Conversational host request failed");
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Conversational host returned an invalid response");
  }
  return value as Record<string, unknown>;
}

function openAiCompatibleProvider(input: {
  id: Extract<HostProviderId, "grok" | "openai">;
  endpoint: string;
  apiKey: string;
  model: string;
  fetchImpl: typeof fetch;
}): HostProviderClient {
  return {
    id: input.id,
    async complete(request): Promise<HostProviderCompletion> {
      const response = await input.fetchImpl(input.endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: input.model,
          instructions: request.system,
          input: request.messages,
          text: { format: OODA_HOST_RESPONSE_FORMAT },
        }),
        signal: request.signal,
      });
      const body = await responseJson(response);
      const text = nestedOutputText(body);
      if (!text) throw new Error("Conversational host returned no text");
      return {
        providerResponseId:
          typeof body.id === "string" ? body.id : crypto.randomUUID(),
        model: typeof body.model === "string" ? body.model : input.model,
        text,
      };
    },
  };
}

function anthropicProvider(input: {
  endpoint: string;
  apiKey: string;
  model: string;
  fetchImpl: typeof fetch;
}): HostProviderClient {
  return {
    id: "claude",
    async complete(request): Promise<HostProviderCompletion> {
      const response = await input.fetchImpl(
        input.endpoint,
        {
          method: "POST",
          headers: {
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "x-api-key": input.apiKey,
          },
          body: JSON.stringify({
            model: input.model,
            max_tokens: 4_096,
            system: request.system,
            messages: request.messages,
          }),
          signal: request.signal,
        },
      );
      const body = await responseJson(response);
      const text = nestedOutputText(body);
      if (!text) throw new Error("Conversational host returned no text");
      return {
        providerResponseId:
          typeof body.id === "string" ? body.id : crypto.randomUUID(),
        model: typeof body.model === "string" ? body.model : input.model,
        text,
      };
    },
  };
}

export function createHostProviderClients(
  config: HostProviderConfig,
  fetchImpl: typeof fetch = fetch,
): HostProviderClient[] {
  const providers: HostProviderClient[] = [];
  // A proxy route wins over the vendor key: same model, subscription billing.
  const grok = config.proxy?.grok;
  const grokKey = grok?.apiKey ?? config.xaiApiKey;
  if (grokKey) {
    providers.push(
      openAiCompatibleProvider({
        id: "grok",
        endpoint: grok ? `${proxyOpenAiBase(grok)}/responses` : "https://api.x.ai/v1/responses",
        apiKey: grokKey,
        model: config.grokModel ?? "grok-4.5",
        fetchImpl,
      }),
    );
  }
  const claude = config.proxy?.claude;
  const claudeKey = claude?.apiKey ?? config.anthropicApiKey;
  if (claudeKey) {
    providers.push(
      anthropicProvider({
        endpoint: claude ? proxyAnthropicMessagesUrl(claude) : "https://api.anthropic.com/v1/messages",
        apiKey: claudeKey,
        model: config.claudeModel ?? "claude-opus-4-6",
        fetchImpl,
      }),
    );
  }
  const openai = config.proxy?.openai;
  const openaiKey = openai?.apiKey ?? config.openaiApiKey;
  if (openaiKey) {
    providers.push(
      openAiCompatibleProvider({
        id: "openai",
        endpoint: openai ? `${proxyOpenAiBase(openai)}/responses` : "https://api.openai.com/v1/responses",
        apiKey: openaiKey,
        model: config.openaiModel ?? "gpt-5",
        fetchImpl,
      }),
    );
  }
  return providers;
}
