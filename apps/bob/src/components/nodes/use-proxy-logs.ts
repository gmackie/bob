"use client";

/**
 * The inference proxy's recent log lines, on demand. Each refresh asks only
 * for lines after the last one shown, so an open panel stays cheap. Lines are
 * redacted on the runner before they leave the host.
 */

import { useCallback, useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { useBobQueryClient } from "~/rpc/react";

const KEEP_LINES = 300;

export interface ProxyLogsControls {
  open: boolean;
  loading: boolean;
  lines: string[];
  errorLogCount?: number;
  error?: string;
  toggle: () => void;
  refresh: () => void;
}

export function useProxyLogs(workspaceId: string): ProxyLogsControls {
  const bobQuery = useBobQueryClient();
  const { mutateAsync, isPending } = useMutation(bobQuery("proxyControl.logs").mutationOptions({}));
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [latest, setLatest] = useState<number | undefined>(undefined);
  const [errorLogCount, setErrorLogCount] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  const load = useCallback(
    async (after?: number) => {
      try {
        const result = await mutateAsync({
          workspaceId,
          requestId: crypto.randomUUID(),
          limit: 150,
          ...(after ? { after } : {}),
        });
        if (!result.ok || !result.logs) {
          setError(result.detail ?? "the proxy did not return its logs");
          return;
        }
        const logs = result.logs;
        setError(undefined);
        setLines((current) => (after ? [...current, ...logs.lines] : [...logs.lines]).slice(-KEEP_LINES));
        if (logs.latest) setLatest(logs.latest);
        setErrorLogCount(logs.errorLogCount);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "request failed");
      }
    },
    [mutateAsync, workspaceId],
  );

  const toggle = useCallback(() => {
    setOpen((was) => {
      if (!was && lines.length === 0) void load();
      return !was;
    });
  }, [lines.length, load]);

  const refresh = useCallback(() => void load(latest), [latest, load]);

  return { open, loading: isPending, lines, errorLogCount, error, toggle, refresh };
}
