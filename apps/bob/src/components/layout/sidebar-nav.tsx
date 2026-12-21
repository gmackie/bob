"use client";

import Link from "next/link";
import { useMemo } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { BellIcon } from "@radix-ui/react-icons";
import { cn } from "@gmacko/core/ui";
import {
  buildSidebarRailRows,
  buildSidebarProjectSummaries,
  getSidebarScopedHref,
  buildSidebarTabBadges,
  getSidebarActiveTabKeyForPath,
  getSidebarModeForPath,
  getSidebarModeItems,
  getSidebarModeTabs,
  getSidebarUtilityItems,
  type SidebarShellMode,
  type SidebarRailStatusTone,
  type SidebarTabBadgeInput,
  type SidebarTabBadgeKey,
  type SidebarProjectEntry,
  type SidebarUtilityItem,
} from "./sidebar-nav-model";
import { SidebarStatusStrip } from "./sidebar-status-strip";
import {
  selectCurrentWorkspace,
  type ShellWorkspace,
} from "./shell-settings-model";
import { useBobQueryClient } from "~/rpc/react";

export interface NavItem {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  href: string;
}
const MODE_ICON: Record<SidebarShellMode, NavItem["icon"]> = {
  tasks: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M3 3.5A1.5 1.5 0 0 1 4.5 2h6A1.5 1.5 0 0 1 12 3.5v8a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 3 11.5v-8Zm1.5-.5a.5.5 0 0 0-.5.5v8a.5.5 0 0 0 .5.5h6a.5.5 0 0 0 .5-.5v-8a.5.5 0 0 0-.5-.5h-6ZM5 5h1v1H5V5Zm2 0h3v1H7V5ZM5 7.25h1v1H5v-1Zm2 0h3v1H7v-1ZM5 9.5h1v1H5v-1Zm2 0h3v1H7v-1Z" />
    </svg>
  ),
  planning: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M4.5 2C3.67 2 3 2.67 3 3.5v8c0 .83.67 1.5 1.5 1.5h6c.83 0 1.5-.67 1.5-1.5v-8c0-.83-.67-1.5-1.5-1.5h-6ZM5 5h5v1H5V5Zm0 2.5h5v1H5v-1Zm0 2.5h3v1H5V10Z" />
    </svg>
  ),
};

const UTILITY_ICON: Record<SidebarUtilityItem["key"], NavItem["icon"]> = {
  discovery: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M10 6.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Zm-.7 3.5a4.5 4.5 0 1 0-.7.7l3.15 3.15a.5.5 0 0 0 .7-.7L9.3 10Z" />
    </svg>
  ),
  onboarding: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M3 2.5A1.5 1.5 0 0 1 4.5 1h6A1.5 1.5 0 0 1 12 2.5v10a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 3 12.5v-10ZM4.5 2a.5.5 0 0 0-.5.5v10a.5.5 0 0 0 .5.5h6a.5.5 0 0 0 .5-.5v-10a.5.5 0 0 0-.5-.5h-6Z" />
      <path d="M5 4.25 6.1 5.35 8.5 3 9.2 3.7 6.1 6.75 4.3 4.95 5 4.25ZM5 8.25 6.1 9.35 8.5 7 9.2 7.7 6.1 10.75 4.3 8.95 5 8.25Z" />
    </svg>
  ),
  executions: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M4 2.8v9.4a.5.5 0 0 0 .77.42l7.2-4.7a.5.5 0 0 0 0-.84l-7.2-4.7A.5.5 0 0 0 4 2.8Z" />
    </svg>
  ),
  "pull-requests": () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="11.5" r="1.5" />
      <circle cx="10.5" cy="3.5" r="1.5" />
      <rect x="4" y="5" width="1" height="5" />
      <path d="M10.5 5v2.5a2 2 0 0 1-2 2H7V8.5h1.5a1 1 0 0 0 1-1V5h1Z" />
    </svg>
  ),
  sdlc: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect x="1.5" y="2" width="4" height="3" rx="0.75" stroke="currentColor" />
      <rect x="9.5" y="2" width="4" height="3" rx="0.75" stroke="currentColor" />
      <rect x="5.5" y="10" width="4" height="3" rx="0.75" stroke="currentColor" />
      <path d="M5.5 3.5h4M11.5 5v2.5H7.5V10" stroke="currentColor" />
    </svg>
  ),
  budget: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M2.5 10.5a5 5 0 1 1 10 0" />
      <path d="M7.5 10.5 10 6.5" />
      <circle cx="7.5" cy="10.5" r="0.9" fill="currentColor" stroke="none" />
    </svg>
  ),
  nodes: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect
        x="2"
        y="4"
        width="11"
        height="8"
        rx="1"
        stroke="currentColor"
        strokeWidth="1"
        fill="none"
      />
      <circle cx="5" cy="8" r="1" />
      <circle cx="7.5" cy="8" r="1" />
      <circle cx="10" cy="8" r="1" />
      <path d="M5 4V2.5" stroke="currentColor" strokeWidth="1" />
      <path d="M10 4V2.5" stroke="currentColor" strokeWidth="1" />
    </svg>
  ),
  providers: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect x="2" y="2.5" width="11" height="3" rx="0.75" />
      <rect x="2" y="6" width="11" height="3" rx="0.75" />
      <rect x="2" y="9.5" width="11" height="3" rx="0.75" />
      <circle cx="4" cy="4" r="0.6" fill="currentColor" stroke="none" />
      <circle cx="4" cy="7.5" r="0.6" fill="currentColor" stroke="none" />
      <circle cx="4" cy="11" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  ),
  hermes: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M7.5 1.5v12M4.25 4.25h6.5M4.25 10.75h6.5"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <path
        d="M5 4.25c0 1.35 1.1 2.45 2.45 2.45h.1A2.45 2.45 0 0 1 10 9.15v1.6M10 4.25v.6A2.45 2.45 0 0 1 7.55 7.3h-.1A2.45 2.45 0 0 0 5 9.75v1"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  ),
  settings: () => (
    <svg
      className="size-[15px]"
      viewBox="0 0 15 15"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M7.5 10a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm0-1a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"
      />
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M6.5 1h2l.35 1.76a4.98 4.98 0 0 1 1.34.78l1.7-.57 1 1.73-1.34 1.19a5.06 5.06 0 0 1 0 1.55l1.34 1.19-1 1.73-1.7-.57a4.98 4.98 0 0 1-1.34.78L8.5 14h-2l-.35-1.76a4.98 4.98 0 0 1-1.34-.78l-1.7.57-1-1.73 1.34-1.19a5.06 5.06 0 0 1 0-1.55L2.11 6.37l1-1.73 1.7.57a4.98 4.98 0 0 1 1.34-.78L6.5 1Zm.82 1-.28 1.4-.5.18a3.98 3.98 0 0 0-1.07.62l-.41.34-1.36-.45-.32.55 1.07.95-.09.53a4.06 4.06 0 0 0 0 1.24l.09.53-1.07.95.32.55 1.36-.45.41.34c.32.26.68.47 1.07.62l.5.18.28 1.4h.64l.28-1.4.5-.18a3.98 3.98 0 0 0 1.07-.62l.41-.34 1.36.45.32-.55-1.07-.95.09-.53a4.06 4.06 0 0 0 0-1.24l-.09-.53 1.07-.95-.32-.55-1.36.45-.41-.34a3.98 3.98 0 0 0-1.07-.62l-.5-.18L7.96 2h-.64Z"
      />
    </svg>
  ),
};

function TabIcon({ label }: { label: string }) {
  return (
    <span className="flex size-[15px] shrink-0 items-center justify-center rounded-sm bg-current/10 text-[10px] font-bold">
      {label.slice(0, 1)}
    </span>
  );
}

interface SidebarNavProps {
  collapsed: boolean;
}

type WorkspaceMembership = {
  workspace?: ShellWorkspace | null;
};

function BadgeCount({
  count,
  collapsed,
}: {
  count: number;
  collapsed: boolean;
}) {
  return (
    <span
      className={cn(
        "ml-auto rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-muted-foreground",
        count > 0 && "bg-primary/10 text-primary",
        collapsed && "absolute right-1 top-1 ml-0 min-w-4 text-center",
      )}
      aria-label={`${count} items`}
    >
      {count}
    </span>
  );
}

const RAIL_ROW_TONE_CLASS: Record<SidebarRailStatusTone, string> = {
  success: "bg-emerald-500",
  warning: "bg-amber-500",
  danger: "bg-rose-500",
  default: "bg-muted-foreground",
};

const RAIL_ROW_BADGE_CLASS: Record<SidebarRailStatusTone, string> = {
  success: "bg-emerald-500/10 text-emerald-500",
  warning: "bg-amber-500/10 text-amber-500",
  danger: "bg-rose-500/10 text-rose-500",
  default: "bg-muted text-muted-foreground",
};

export function SidebarNav({ collapsed }: SidebarNavProps) {
  const bobQuery = useBobQueryClient();
  const pathname = usePathname() ?? "";
  const searchParams = useSearchParams();
  const mode = getSidebarModeForPath(pathname);
  const modeItems = getSidebarModeItems();
  const modeTabs = getSidebarModeTabs(mode);
  const activeTabKey = getSidebarActiveTabKeyForPath(
    pathname,
    searchParams?.toString() ?? "",
  );
  const utilityItems = getSidebarUtilityItems();
  const { data: workspaceMemberships } = useQuery(
    bobQuery("projects.workspace.list").queryOptions(undefined, {
      staleTime: 60_000,
      refetchInterval: 30_000,
    }),
  );
  const workspaces = useMemo(() => {
    const memberships = (workspaceMemberships ??
      []) as unknown as WorkspaceMembership[];
    return memberships.flatMap((membership) =>
      membership.workspace ? [membership.workspace] : [],
    );
  }, [workspaceMemberships]);
  const currentWorkspace = selectCurrentWorkspace(
    workspaces,
    searchParams?.get("workspace") ?? null,
  );
  const workspaceId = currentWorkspace?.id ?? "";
  const { data: workItems } = useQuery(
    bobQuery("workItem.list").queryOptions(
      { workspaceId, limit: 100 },
      { enabled: Boolean(workspaceId), refetchInterval: 10_000 },
    ),
  );
  // Dispatchable-scoped fetch + uncapped counts so the queue/outcome badges are
  // accurate instead of counting a recency-capped page (which read 0 backlog).
  const { data: dispatchableItems } = useQuery(
    bobQuery("workItem.list").queryOptions(
      {
        workspaceId,
        statuses: ["backlog", "todo", "ready", "draft"],
        limit: 100,
      },
      { enabled: Boolean(workspaceId), refetchInterval: 10_000 },
    ),
  );
  const { data: statusCounts } = useQuery(
    bobQuery("workItem.statusCounts").queryOptions(
      { workspaceId },
      { enabled: Boolean(workspaceId), refetchInterval: 10_000 },
    ),
  );
  const { data: executionSessions } = useQuery(
    bobQuery("agent.run.list").queryOptions(
      { workspaceId, limit: 50 },
      { enabled: Boolean(workspaceId), refetchInterval: 10_000 },
    ),
  );
  // Cross-workspace runs for the recent-outcomes badge. The tab links to the
  // /runs "All" feed, so the badge counts what that feed renders instead of the
  // workspace-scoped tally (which read 0 while /runs showed every workspace).
  const { data: recentOutcomeRuns } = useQuery(
    bobQuery("agent.run.listAll").queryOptions(
      { limit: 50 },
      { refetchInterval: 10_000 },
    ),
  );
  const { data: planningSessions } = useQuery(
    bobQuery("planning.session.list").queryOptions(
      { workspaceId, limit: 50 },
      { enabled: Boolean(workspaceId), refetchInterval: 10_000 },
    ),
  );
  const { data: projects } = useQuery(
    bobQuery("project.list").queryOptions(
      { workspaceId },
      { enabled: Boolean(workspaceId), refetchInterval: 15_000 },
    ),
  );
  const tabBadges = buildSidebarTabBadges({
    workItems: (workItems ?? []) as SidebarTabBadgeInput["workItems"],
    dispatchableItems: (dispatchableItems ??
      []) as SidebarTabBadgeInput["dispatchableItems"],
    statusCounts: (statusCounts ??
      undefined) as SidebarTabBadgeInput["statusCounts"],
    recentOutcomeRuns: [
      ...(recentOutcomeRuns ?? []),
    ] as SidebarTabBadgeInput["recentOutcomeRuns"],
    executionSessions: [
      ...(executionSessions ?? []),
    ] as SidebarTabBadgeInput["executionSessions"],
    planningSessions: [
      ...(planningSessions ?? []),
    ] as SidebarTabBadgeInput["planningSessions"],
    projects: buildSidebarProjectSummaries([
      ...(projects ?? []),
    ] as SidebarProjectEntry[]),
  });
  const activeTab =
    modeTabs.find((item) => item.key === activeTabKey) ?? modeTabs[0];
  const projectRows = buildSidebarProjectSummaries([
    ...(projects ?? []),
  ] as SidebarProjectEntry[]);
  const railRows = activeTab
    ? buildSidebarRailRows({
        tab: activeTab.key as SidebarTabBadgeKey,
        workspaceId,
        workItems: (workItems ?? []) as SidebarTabBadgeInput["workItems"],
        executionSessions: [
          ...(executionSessions ?? []),
        ] as SidebarTabBadgeInput["executionSessions"],
        planningSessions: [
          ...(planningSessions ?? []),
        ] as SidebarTabBadgeInput["planningSessions"],
        projects: projectRows,
      })
    : [];

  return (
    <nav className="flex flex-1 flex-col gap-3 px-2 py-3">
      <div className="flex flex-col gap-1">
        {!collapsed && (
          <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            Mode
          </div>
        )}
        {modeItems.map((item) => {
          const isActive = mode === item.key;
          const Icon = MODE_ICON[item.icon];

          return (
            <Link
              key={item.key}
              href={getSidebarScopedHref(item.href, workspaceId)}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                isActive
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
                collapsed && "justify-center px-0",
              )}
              title={collapsed ? item.label : undefined}
            >
              <Icon className="size-[15px] shrink-0" />
              {!collapsed && <span>{item.label}</span>}
            </Link>
          );
        })}
      </div>

      <div className="flex flex-col gap-1">
        {!collapsed && (
          <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            {mode === "tasks" ? "Tasks" : "Planning"}
          </div>
        )}
        {modeTabs.map((item) => {
          const isActive = item.key === activeTab?.key;

          return (
            <Link
              key={item.key}
              href={getSidebarScopedHref(item.href, workspaceId)}
              className={cn(
                "relative flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                isActive
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
                collapsed && "justify-center px-0",
              )}
              title={
                collapsed
                  ? `${item.label}: ${tabBadges[item.key as SidebarTabBadgeKey]}`
                  : undefined
              }
            >
              <TabIcon label={item.label} />
              {!collapsed && <span>{item.label}</span>}
              <BadgeCount
                count={tabBadges[item.key as SidebarTabBadgeKey]}
                collapsed={collapsed}
              />
            </Link>
          );
        })}
        {!collapsed && railRows.length > 0 ? (
          <div className="mt-2 space-y-1 border-t border-border/70 pt-2">
            {railRows.map((row) => (
              <Link
                key={row.id}
                href={row.href}
                className="flex min-w-0 gap-2 rounded-lg px-2 py-2 transition-colors hover:bg-accent"
              >
                <span
                  className={cn(
                    "mt-1.5 size-1.5 shrink-0 rounded-full",
                    RAIL_ROW_TONE_CLASS[row.statusTone],
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-foreground">
                    {row.title}
                  </span>
                  <span className="mt-1 flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "rounded-full px-1.5 py-0.5 text-[10px] font-semibold",
                        RAIL_ROW_BADGE_CLASS[row.statusTone],
                      )}
                    >
                      {row.statusLabel}
                    </span>
                    <span className="truncate rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                      {row.agentLabel}
                    </span>
                    {row.detailLabel ? (
                      <span className="truncate rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
                        {row.detailLabel}
                      </span>
                    ) : null}
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {row.lastUpdatedLabel}
                    </span>
                  </span>
                </span>
              </Link>
            ))}
          </div>
        ) : null}
      </div>

      <div className="mt-2 flex flex-col gap-1 border-t border-border pt-3">
        {!collapsed && (
          <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            System
          </div>
        )}
        {utilityItems.map((item) => {
          const isActive =
            pathname === item.href || pathname.startsWith(item.href + "/");
          const Icon = UTILITY_ICON[item.key];

          return (
            <Link
              key={item.href}
              href={getSidebarScopedHref(item.href, workspaceId)}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                isActive
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
                collapsed && "justify-center px-0",
              )}
              title={collapsed ? item.label : undefined}
            >
              <Icon className="size-[15px] shrink-0" />
              {!collapsed && <span>{item.label}</span>}
            </Link>
          );
        })}
        {/* One glance: proxy, agents, queue. Lives on every page so an outage
            is visible without opening Nodes. */}
        {workspaceId ? (
          <SidebarStatusStrip workspaceId={workspaceId} collapsed={collapsed} />
        ) : null}
      </div>
    </nav>
  );
}

interface NotificationButtonProps {
  collapsed: boolean;
  unreadCount?: number;
  onClick?: () => void;
}

export function NotificationButton({
  collapsed,
  unreadCount = 0,
  onClick,
}: NotificationButtonProps) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        collapsed && "justify-center px-0",
      )}
      title={collapsed ? "Notifications" : undefined}
    >
      <span className="relative">
        <BellIcon className="size-[15px] shrink-0" />
        {unreadCount > 0 && (
          <span className="absolute -right-1 -top-1 size-2 rounded-full bg-primary" />
        )}
      </span>
      {!collapsed && <span>Notifications</span>}
    </button>
  );
}
