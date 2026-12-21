import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { describeProxyUsage, formatTokens, RunProxyUsageView } from "../run-proxy-usage";

const row = {
  provider: "claude",
  model: "claude-opus-5-5",
  account: "g…@example.com",
  requests: 3,
  failed: 1,
  inputTokens: 12_400,
  outputTokens: 980,
  reasoningTokens: 0,
  cacheReadTokens: 1_250_000,
  cacheCreationTokens: 0,
  totalTokens: 1_263_380,
};

describe("run proxy usage", () => {
  it("formats token counts compactly", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1_250)).toBe("1.3k");
    expect(formatTokens(12_400)).toBe("12k");
    expect(formatTokens(1_250_000)).toBe("1.3M");
  });

  it("describes each serving account and model", () => {
    expect(describeProxyUsage([row])).toEqual([
      {
        key: "g…@example.com|claude-opus-5-5",
        provider: "Claude",
        account: "g…@example.com",
        model: "claude-opus-5-5",
        tokens: "12k in · 980 out · 1.3M cached",
        requests: "3 requests · 1 failed",
        total: "1.3M",
      },
    ]);
  });

  it("renders the serving account, and says so when nothing was recorded", () => {
    const html = renderToStaticMarkup(<RunProxyUsageView rows={[row]} />);
    expect(html).toContain("Served by");
    expect(html).toContain("g…@example.com");
    expect(html).toContain("claude-opus-5-5");
    expect(renderToStaticMarkup(<RunProxyUsageView rows={[]} />)).toContain("No inference-proxy usage recorded");
  });

  it("links the serving account to its account page", () => {
    const html = renderToStaticMarkup(<RunProxyUsageView rows={[{ ...row, authIndex: "0123456789abcdef" }]} />);
    expect(html).toContain('href="/providers/claude/accounts/0123456789abcdef"');
    expect(describeProxyUsage([row])[0]).not.toHaveProperty("href");
  });
});
