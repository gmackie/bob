import type { ChatMessage } from "@gmacko/core/inference";
import { proxyOpenAiBase, resolveHttpInferenceRoute, type EnvSource } from "@gmacko/core/inference-proxy";

type GrokResult = { text: string };

/**
 * Where a Grok call goes: the inference proxy's xAI subscription when this
 * host is routed through it, the metered xAI API otherwise. Undefined when
 * neither is configured.
 */
export function grokEndpoint(env: EnvSource = process.env): { url: string; key: string; via: "proxy" | "xai" } | undefined {
  const route = resolveHttpInferenceRoute("grok", env);
  if (route) return { url: `${proxyOpenAiBase(route)}/chat/completions`, key: route.apiKey, via: "proxy" };
  const key = env.XAI_API_KEY?.trim();
  return key ? { url: "https://api.x.ai/v1/chat/completions", key, via: "xai" } : undefined;
}

export async function completeGrok(
  model: string,
  messages: ChatMessage[],
  opts: {
    json?: boolean;
    maxTokens?: number;
    temperature?: number;
    signal?: AbortSignal;
    env?: EnvSource;
    fetch?: typeof fetch;
  },
): Promise<GrokResult> {
  const endpoint = grokEndpoint(opts.env);
  if (!endpoint) {
    throw new Error("grok agent routing needs an inference proxy route or XAI_API_KEY");
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: opts.temperature ?? 0.9,
  };
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.json) body.response_format = { type: "json_object" };

  const res = await (opts.fetch ?? fetch)(endpoint.url, {
    method: "POST",
    signal: opts.signal,
    headers: {
      Authorization: `Bearer ${endpoint.key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`grok ${res.status}${endpoint.via === "proxy" ? " (via proxy)" : ""}: ${await res.text()}`);
  }

  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[];
  };

  return { text: data.choices?.[0]?.message?.content ?? "" };
}
