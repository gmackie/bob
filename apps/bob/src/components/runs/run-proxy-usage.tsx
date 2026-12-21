"use client";

/**
 * Which inference-proxy accounts served this run, and what each spent.
 *
 * The rows come from the proxy's own usage records, linked to the run's
 * session by the runner (budget.runUsage). Labels are the masked account
 * names; nothing here can identify a person. When the run did not go through
 * the proxy, or its usage has not been collected yet, the card says so rather
 * than showing zeros.
 */

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";

import { Card } from "@gmacko/core/ui/card";
import { providerLabel } from "@bob/ws";

import { useBobQueryClient } from "~/rpc/react";

export interface RunProxyUsageRow {
  provider: string;
  model: string;
  account: string;
  /** The serving account's index; its account page is addressed by it. */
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

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  return String(count);
}

/** One line per serving account and model, as a person reads it. */
export function describeProxyUsage(rows: readonly RunProxyUsageRow[]) {
  return rows.map((row) => ({
    key: `${row.account}|${row.model}`,
    provider: providerLabel(row.provider),
    account: row.account,
    ...(row.authIndex ? { href: `/providers/${encodeURIComponent(row.provider)}/accounts/${encodeURIComponent(row.authIndex)}` } : {}),
    model: row.model,
    tokens: `${formatTokens(row.inputTokens)} in · ${formatTokens(row.outputTokens)} out${
      row.cacheReadTokens > 0 ? ` · ${formatTokens(row.cacheReadTokens)} cached` : ""
    }`,
    requests: `${row.requests} request${row.requests === 1 ? "" : "s"}${row.failed > 0 ? ` · ${row.failed} failed` : ""}`,
    total: formatTokens(row.totalTokens),
  }));
}

export function RunProxyUsageView({ rows }: { rows: readonly RunProxyUsageRow[] }) {
  const lines = describeProxyUsage(rows);
  return (
    <Card className="p-4" data-testid="run-proxy-usage">
      <h3 className="text-muted-foreground mb-3 text-xs font-medium uppercase tracking-wider">Served by</h3>
      {lines.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No inference-proxy usage recorded for this run. Either it did not go through the proxy, or its usage has not been
          collected yet.
        </p>
      ) : (
        <table className="w-full text-sm">
          <tbody className="divide-y divide-border">
            {lines.map((line) => (
              <tr key={line.key}>
                <td className="py-1.5 pr-3">
                  <span className="font-medium">{line.provider}</span>
                  {line.href ? (
                    <Link href={line.href} className="ml-2 font-mono text-xs text-muted-foreground hover:text-primary hover:underline">
                      {line.account}
                    </Link>
                  ) : (
                    <span className="ml-2 font-mono text-xs text-muted-foreground">{line.account}</span>
                  )}
                </td>
                <td className="py-1.5 pr-3 font-mono text-xs">{line.model}</td>
                <td className="py-1.5 pr-3 text-xs text-muted-foreground">{line.tokens}</td>
                <td className="py-1.5 text-right text-xs text-muted-foreground">{line.requests}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

export function RunProxyUsage({ runId, running }: { runId: string; running?: boolean }) {
  const bobQuery = useBobQueryClient();
  const { data, isLoading, isError } = useQuery(
    bobQuery("budget.runUsage").queryOptions({ runId }, { refetchInterval: running ? 30_000 : false }),
  );
  if (isLoading || isError || !data) return null;
  return <RunProxyUsageView rows={data.served} />;
}
