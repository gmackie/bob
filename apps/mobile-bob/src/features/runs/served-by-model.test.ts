import { describe, expect, it } from "vitest";
import { FAKE_TOKEN, IDX_A } from "@bob/ws/accounts/testing";

import { buildServedBy } from "./served-by-model";
import type { ServedByRow } from "./served-by-model";

const row = (over: Partial<ServedByRow> = {}): ServedByRow => ({
  provider: "claude",
  model: "claude-opus-5-5",
  account: "a…@example.com",
  authIndex: IDX_A,
  requests: 12,
  failed: 1,
  inputTokens: 42_000,
  outputTokens: 3_100,
  reasoningTokens: 0,
  cacheReadTokens: 1_250_000,
  cacheCreationTokens: 0,
  totalTokens: 1_295_100,
  ...over,
});

describe("buildServedBy", () => {
  it("says which account served the run and what it spent, linking to its account screen", () => {
    expect(buildServedBy([row()])).toEqual([
      {
        key: `claude|${IDX_A}|0`,
        provider: "Claude",
        account: "a…@example.com",
        href: `/providers/claude/accounts/${IDX_A}`,
        model: "claude-opus-5-5",
        tokens: "42k in · 3.1k out · 1.3M cached",
        requests: "12 requests · 1 failed",
        total: "1.3M",
      },
    ]);
  });

  it("has no link without an account index, and reads one request plainly", () => {
    const [line] = buildServedBy([row({ authIndex: undefined, requests: 1, failed: 0, cacheReadTokens: 0 })]);
    expect(line?.href).toBeUndefined();
    expect(line?.requests).toBe("1 request");
    expect(line?.tokens).toBe("42k in · 3.1k out");
  });

  it("masks an unmasked account label and scrubs a token-like model", () => {
    const [line] = buildServedBy([row({ account: "alice.smith@example.com", model: FAKE_TOKEN })]);
    expect(line?.account).toBe("a…@example.com");
    expect(JSON.stringify(line)).not.toContain(FAKE_TOKEN);
  });

  it("is empty when the run did not go through the proxy", () => {
    expect(buildServedBy([])).toEqual([]);
  });
});
