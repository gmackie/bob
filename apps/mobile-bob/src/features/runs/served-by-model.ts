import { providerLabel } from "@bob/ws";
import { accountHref, accountName, formatTokens, safeText } from "@bob/ws/accounts";

/**
 * "Served by" on the phone's run detail (2026-12-20 plan, Phase 5): which
 * inference-proxy accounts served the run and what each spent, from
 * budget.runUsage, as the web's run page shows it. A row with an account
 * index opens that account's screen. Account names go through the shared
 * masking again, so an older runner's unmasked label cannot show an address.
 */

export interface ServedByRow {
  provider: string;
  model: string;
  account: string;
  authIndex?: string;
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}

export interface ServedByLine {
  key: string;
  provider: string;
  account: string;
  href?: string;
  model: string;
  tokens: string;
  requests: string;
  total: string;
}

export function buildServedBy(rows: readonly ServedByRow[]): ServedByLine[] {
  return rows.map((row, index) => {
    const href = accountHref(row.provider, row.authIndex);
    return {
      // Built from the index, not the model or label, so not even a key carries raw text.
      key: `${row.provider}|${row.authIndex ?? "-"}|${index}`,
      provider: providerLabel(row.provider),
      account: accountName(row.account, row.authIndex),
      ...(href ? { href } : {}),
      model: safeText(row.model, 80) ?? "unknown model",
      tokens: `${formatTokens(row.inputTokens)} in · ${formatTokens(row.outputTokens)} out${row.cacheReadTokens > 0 ? ` · ${formatTokens(row.cacheReadTokens)} cached` : ""}`,
      requests: `${row.requests} request${row.requests === 1 ? "" : "s"}${row.failed > 0 ? ` · ${row.failed} failed` : ""}`,
      total: formatTokens(row.totalTokens),
    };
  });
}

export const SERVED_BY_EMPTY = "No inference-proxy usage recorded for this run. Either it did not go through the proxy, or its usage has not been collected yet.";
