"use client";

/** Small pieces the provider-account controls share: button styles and the status line under a control. */

import { cn } from "@gmacko/core/ui";

export const BUTTON = "rounded-md border border-border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";
export const PRIMARY = "rounded-md bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50";

export function Notice({ notice }: { notice: { ok: boolean; text: string } | null }) {
  if (!notice) return null;
  return (
    <p role="status" className={cn("mt-2 text-[12.5px]", notice.ok ? "text-emerald-700 dark:text-emerald-300" : "text-rose-700 dark:text-rose-300")}>
      {notice.text}
    </p>
  );
}
