import { describe, expect, it } from "vitest";

import {
  accountName,
  buildMeters,
  buildSpark,
  coolingLabel,
  dedupeAccounts,
  maskEmails,
  parseRange,
  pickProxyHost,
  planLabel,
  safeText,
  scrubSecrets,
  sumUsage,
  tokenLabel,
  windowLabel,
} from "../accounts-model.js";
import { accountB, FAKE_JWT, FAKE_TOKEN, FP_BOB, H, iso, liveAccount, NOW, snapshot, summary, usageRow } from "./fixtures.js";

describe("safety", () => {
  it("masks an address down to its first letter and leaves masked labels alone", () => {
    expect(maskEmails("graham.smith@example.com")).toBe("g…@example.com");
    expect(maskEmails("g…@example.com")).toBe("g…@example.com");
    expect(accountName("someone@example.org")).toBe("s…@example.org");
    expect(accountName("", "0123456789abcdef")).toBe("account 01234567");
  });

  it("scrubs anything shaped like a credential but keeps model ids readable", () => {
    expect(scrubSecrets(`refresh failed for ${FAKE_TOKEN}`)).toBe("refresh failed for [redacted]");
    expect(scrubSecrets(`token ${FAKE_JWT}`)).toBe("token [redacted]");
    expect(scrubSecrets("Authorization: Bearer abcdef123456")).not.toContain("abcdef123456");
    expect(scrubSecrets(`fp ${FP_BOB}`)).toBe("fp [redacted]");
    expect(scrubSecrets("claude-opus-5-5-20261201-thinking")).toBe("claude-opus-5-5-20261201-thinking");
    expect(safeText(`  x@y.com said ${FAKE_TOKEN}  `)).toBe("x@y.com said [redacted]");
    expect(safeText(undefined)).toBeUndefined();
  });
});

describe("meters", () => {
  it("orders windows week, per-model week, 5 hours and names them", () => {
    const meters = buildMeters(summary().meters, NOW);
    expect(meters.map((m) => m.label)).toEqual(["Week", "Fable week", "5 hours"]);
    expect(meters[0]).toMatchObject({ usedPct: 58, tone: "mid", sourceLabel: "from the poller" });
    expect(meters[0]!.valueLabel).toMatch(/^58% · resets /);
    expect(meters[2]).toMatchObject({ usedPct: 12, tone: "ok", sourceLabel: "from headers" });
  });

  it("says lifts for a full window", () => {
    const [week, short] = buildMeters(accountB().meters, NOW);
    expect(week!.tone).toBe("hi");
    expect(short!.valueLabel).toMatch(/^100% · lifts /);
  });

  it("names other windows plainly", () => {
    expect(windowLabel("1440m")).toBe("1 day");
    expect(windowLabel("120m")).toBe("2 hours");
    expect(windowLabel("code_review")).toBe("Code review");
  });
});

describe("status lines", () => {
  it("reads the plan, the token and the cooldown", () => {
    expect(planLabel(liveAccount().plan)).toBe("Max 20x");
    expect(planLabel({ planType: "pro" })).toBe("Pro");
    expect(planLabel(undefined)).toBeUndefined();
    expect(tokenLabel(liveAccount(), NOW)).toBe("token renews in 6h");
    expect(tokenLabel(liveAccount({ token: { refreshError: { code: "invalid_grant" } } }), NOW)).toBe("token refresh failed");
    expect(coolingLabel(accountB(), NOW)).toBe("cooling 12m (429)");
    expect(coolingLabel(summary(), NOW)).toBeUndefined();
  });
});

describe("usage", () => {
  it("sums rows and reads p95 from the merged histogram", () => {
    const totals = sumUsage([usageRow(), usageRow({ requests: 50, failed: 4 })]);
    expect(totals.requests).toBe(150);
    expect(totals.failed).toBe(5);
    expect(totals.p95Ms).toBe(10_000);
    expect(sumUsage([])).toMatchObject({ requests: 0, p95Ms: null, failedRate: 0 });
  });

  it("zero-fills the spark so cards line up", () => {
    const hour = `${new Date(NOW.getTime() - H).toISOString().slice(0, 13)}:00:00Z`;
    const bars = buildSpark([usageRow({ key: hour, requests: 8 })], "24h", NOW);
    expect(bars).toHaveLength(24);
    expect(bars.filter((b) => b.requests > 0)).toEqual([expect.objectContaining({ key: hour, requests: 8, heightPct: 100 })]);
    expect(buildSpark([], "7d", NOW)).toHaveLength(28);
    expect(buildSpark([], "90d", NOW)).toHaveLength(30);
  });

  it("parses ranges with 24h as the default", () => {
    expect(parseRange("30d")).toBe("30d");
    expect(parseRange("1y")).toBe("24h");
    expect(parseRange(null)).toBe("24h");
  });
});

describe("accounts", () => {
  it("keeps the newest report per account index", () => {
    const older = summary({ accountId: "old.json", updatedAt: iso(-5 * H) });
    expect(dedupeAccounts([older, summary()]).map((a) => a.accountId)).toEqual(["claude-a.json"]);
  });

  it("acts through the host that reports proxy accounts, owner or not", () => {
    const memberships = [
      { role: "member", workspace: { id: "w1", name: "Lab" } },
      { role: "owner", workspace: { id: "w2", name: "Prod" } },
    ];
    expect(pickProxyHost(memberships, { w2: snapshot() }, "w1")).toMatchObject({ workspaceId: "w2", isOwner: true });
    expect(pickProxyHost(memberships, { w1: snapshot(), w2: snapshot() }, "w1")).toMatchObject({ workspaceId: "w1", isOwner: false });
    // No snapshot yet: an owned workspace, so the page subscribes and can find the proxy.
    expect(pickProxyHost(memberships, {}, null)).toMatchObject({ workspaceId: "w2", snapshot: null, isOwner: true });
    expect(pickProxyHost(memberships, {}, "w1")).toMatchObject({ workspaceId: "w2", isOwner: true });
    expect(pickProxyHost([{ role: "member", workspace: { id: "w1", name: "Lab" } }], {}, "w1")).toMatchObject({ workspaceId: "w1", isOwner: false });
    expect(pickProxyHost([], {}, null)).toEqual({ workspaceId: null, snapshot: null, isOwner: false });
  });
});
