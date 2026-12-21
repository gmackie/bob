import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { DEFAULT_BUDGET_POLICY, normalizeBudgetPolicy } from "@bob/ws";

import { AccountGrid } from "../account-card";
import { buildCooldowns, buildGovernorView, buildIdentity, buildModels, buildQuotaWindows, buildRuns, buildTokenLifecycle, buildUsage } from "../account-page-model";
import { CooldownsAndToken, EventTimeline, GovernorSummary, IdentityHeader, ModelsServed, QuotaWindows, RunsServed, UsageSections } from "../account-sections";
import { describeEvent } from "../events-model";
import { ResetTimelineView, WeeklyComparisonView } from "../provider-charts";
import { buildAccountCards, buildProvidersIndex, buildResetTimeline, buildWeeklyComparison } from "../provider-model";
import { ProvidersTable } from "../providers-table";
import { accountB, codex, detail, FAKE_JWT, FAKE_TOKEN, FP_BOB, IDX_A, IDX_B, iso, liveAccount, NOW, snapshot, summary } from "./fixtures";

/** Everything the provider pages render from one set of fixtures, as one string. */
function renderAll(accounts: ReturnType<typeof summary>[], options: { leaky?: boolean } = {}) {
  const live = options.leaky
    ? liveAccount({
        detail: `upstream said ${FAKE_TOKEN}`,
        token: { refreshError: { code: "invalid_grant", message: `bad refresh token ${FAKE_TOKEN} for real.person@example.com` }, expiresAt: iso(3_600_000) },
        routing: { note: `bearer ${FAKE_JWT}`, excludedModels: [] },
        plan: { accountType: "real.person@example.com" },
      })
    : liveAccount();
  const snap = snapshot([live]);
  const cards = buildAccountCards(accounts, "claude", { snapshot: snap, range: "24h", now: NOW });
  const d = detail({ account: accounts[0] ?? summary() });
  const events = [
    { id: 2, accountId: "claude-real.person@example.com.json", authIndex: IDX_A, provider: "claude", kind: "refresh_failed", actor: null, before: null, after: { code: "invalid_grant" }, detail: `token ${FAKE_TOKEN}`, occurredAt: iso(-60_000) },
    { id: 1, accountId: "claude-real.person@example.com.json", authIndex: null, provider: "claude", kind: "control", actor: "user-1", before: { note: null }, after: { action: "credential_fields_set", ok: true, note: `key ${FAKE_TOKEN}` }, detail: null, occurredAt: iso(-120_000) },
  ];
  const html = [
    renderToStaticMarkup(<ProvidersTable rows={buildProvidersIndex(accounts, snap, NOW)} />),
    renderToStaticMarkup(<AccountGrid cards={cards} empty="none" />),
    renderToStaticMarkup(<ResetTimelineView timeline={buildResetTimeline(accounts, "claude", NOW)} />),
    renderToStaticMarkup(<WeeklyComparisonView rows={buildWeeklyComparison(accounts, "claude", { [IDX_A]: d }, NOW)} rangeLabel="last 24 hours" />),
    renderToStaticMarkup(<IdentityHeader identity={buildIdentity(d, live, NOW)} />),
    renderToStaticMarkup(<QuotaWindows windows={buildQuotaWindows(d, [], NOW)} from={NOW.getTime() - 86_400_000} to={NOW.getTime()} />),
    renderToStaticMarkup(<UsageSections usage={buildUsage(d)} />),
    renderToStaticMarkup(<CooldownsAndToken cooldowns={buildCooldowns(d, live, NOW)} lifecycle={buildTokenLifecycle(d, live, NOW)} />),
    renderToStaticMarkup(<EventTimeline lines={events.map((e) => describeEvent(e, NOW))} />),
    renderToStaticMarkup(<RunsServed runs={buildRuns([], NOW)} />),
    renderToStaticMarkup(<ModelsServed models={buildModels(["claude-opus-5-5"], live)} source="" />),
  ];
  return html.join("\n");
}

describe("provider pages render", () => {
  it("with no data", () => {
    expect(renderToStaticMarkup(<ProvidersTable rows={[]} />)).toContain("No proxy account has reported yet");
    expect(renderToStaticMarkup(<AccountGrid cards={[]} empty="No account for this provider has reported through the proxy." />)).toContain("No account for this provider");
    expect(renderToStaticMarkup(<ResetTimelineView timeline={buildResetTimeline([], "claude", NOW)} />)).toContain("No window resets");
    expect(renderToStaticMarkup(<WeeklyComparisonView rows={[]} rangeLabel="x" />)).toContain("No accounts to compare");
    expect(renderToStaticMarkup(<EventTimeline lines={[]} />)).toContain("Nothing has happened");
    expect(renderToStaticMarkup(<RunsServed runs={[]} />)).toContain("No Bob run");
    expect(renderToStaticMarkup(<ModelsServed models={[]} source="" />)).toContain("not listed");
    const empty = detail({ usageByModel: [], usageByCaller: [], failures: { requests: 0, failed: 0, rate: 0 }, latency: { p50Ms: null, p95Ms: null, meanMs: null, histogram: [] }, account: summary({ meters: [] }) });
    expect(renderToStaticMarkup(<QuotaWindows windows={buildQuotaWindows(empty, [], NOW)} from={0} to={1} />)).toContain("No quota window reported");
    expect(renderToStaticMarkup(<UsageSections usage={buildUsage(empty)} />)).toContain("No tokens in this range.");
    expect(renderToStaticMarkup(<CooldownsAndToken cooldowns={[]} lifecycle={[]} />)).toContain("Not cooling down.");
  });

  it("with one account", () => {
    const html = renderAll([summary()]);
    expect(html).toContain("a…@example.com");
    expect(html).toContain(`href="/providers/claude/accounts/${IDX_A}"`);
    expect(html).toContain("Fable week");
    expect(html).toContain("Max 20x");
    expect(html.match(/data-testid="account-card-/g)).toHaveLength(1);
  });

  it("with many accounts", () => {
    const html = renderAll([summary(), accountB(), codex()]);
    expect(html.match(/data-testid="account-card-/g)).toHaveLength(2);
    expect(html).toContain(`href="/providers/claude/accounts/${IDX_B}"`);
    expect(html).toContain("cooling 12m (429)");
    expect(html).toContain('data-testid="providers-row-codex"');
  });

  it("masks every address and never renders anything token-like", () => {
    const leaky = [summary({ label: "real.person@example.com", detail: `failed with ${FAKE_TOKEN}`, status: "error", refreshError: FAKE_TOKEN })];
    const html = renderAll(leaky, { leaky: true });
    expect(html).toContain("r…@example.com");
    expect(html).not.toContain("real.person");
    expect(html).not.toContain(FAKE_TOKEN);
    expect(html).not.toContain(FAKE_JWT);
    expect(html).not.toContain(FP_BOB);
    // Nothing long and opaque in what a person can read (text, titles, labels), whatever its shape.
    const readable = html.replace(/\s(?:class|style)="[^"]*"/g, " ").replace(/<\/?[a-z][^>]*?(?:\s(?:title|aria-label)="([^"]*)")?[^>]*>/g, " $1 ");
    expect(readable).not.toMatch(/[A-Za-z0-9_+/=]{32,}/);
  });

  it("shows the governor's reason", () => {
    const view = buildGovernorView(normalizeBudgetPolicy(DEFAULT_BUDGET_POLICY), undefined, "claude-a.json");
    expect(renderToStaticMarkup(<GovernorSummary view={view} />)).toContain("no reading for this account yet");
  });
});
