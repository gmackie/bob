import { describe, expect, it } from "vitest";

import {
  buildPlanningSections,
  getAgentChatHref,
  getNotificationsHref,
  getNotificationTargetHref,
  getPlanningHref,
  getProjectHref,
  getSessionHref,
  getTaskWorkspaceHref,
  getWorkItemHref,
  groupActiveTaskStatuses,
  groupPlanningWorkItems,
} from "./navigation";

describe("planning navigation", () => {
  it("builds stable planning and execution routes", () => {
    expect(getPlanningHref()).toBe("/planning");
    expect(getAgentChatHref()).toBe("/chat");
    expect(getProjectHref("project-123")).toBe("/projects/project-123");
    expect(getProjectHref("project-123", "workspace-1")).toBe(
      "/projects/project-123?workspace=workspace-1",
    );
    expect(getWorkItemHref("task-456")).toBe("/work-items/task-456");
    expect(getWorkItemHref("task-456", "workspace-1")).toBe(
      "/work-items/task-456?workspace=workspace-1",
    );
    expect(getTaskWorkspaceHref("task-456")).toBe(
      "/work-items/task-456/workspace",
    );
    expect(getTaskWorkspaceHref("task-456", "workspace-1")).toBe(
      "/work-items/task-456/workspace?workspace=workspace-1",
    );
    expect(getSessionHref("session-1")).toBe("/sessions/session-1");
    expect(getSessionHref("session-1", "workspace-1")).toBe(
      "/sessions/session-1?workspace=workspace-1",
    );
    expect(getNotificationsHref()).toBe("/notifications");
  });

  it("builds notification tap targets without dropping workspace context", () => {
    expect(
      getNotificationTargetHref({
        workItemId: "task-456",
        workspaceId: "workspace-1",
      }),
    ).toBe("/work-items/task-456?workspace=workspace-1");
    expect(getNotificationTargetHref({ url: "/runs" })).toBe("/tasks");
    expect(getNotificationTargetHref({})).toBeNull();
  });

  it("routes SDLC pushes to the Attention item, ahead of any other field", () => {
    expect(getNotificationTargetHref({ type: "sdlc", itemId: "item-1" })).toBe("/attention/item-1");
    expect(getNotificationTargetHref({ type: "sdlc", itemId: "a/b?c" })).toBe("/attention"); // not a plain id
    expect(getNotificationTargetHref({ type: "sdlc" })).toBe("/attention");
    expect(getNotificationTargetHref({ type: "sdlc", itemId: "i", workItemId: "w" })).toBe("/attention/i");
    // Other types still route as before.
    expect(getNotificationTargetHref({ type: "run", itemId: "i", sessionId: "s" })).toBe("/sessions/s");
  });

  it("keeps route identifiers within one encoded path segment", () => {
    expect(getSessionHref("run/one?other=true")).toBe(
      "/sessions/run%2Fone%3Fother%3Dtrue",
    );
    expect(getProjectHref("project#two")).toBe("/projects/project%23two");
  });

  it("validates raw notification URLs against current mobile routes", () => {
    expect(
      getNotificationTargetHref({ url: "/sessions/run-1?workspace=space-1" }),
    ).toBe("/sessions/run-1?workspace=space-1");
    expect(getNotificationTargetHref({ url: "/settings/account" })).toBe(
      "/settings/account",
    );
    for (const url of [
      "https://example.com",
      "//example.com",
      "/missing",
      "/session/old",
      "/sessions/%zz",
      "/\\example.com",
    ]) {
      expect(getNotificationTargetHref({ url })).toBeNull();
    }
    expect(
      getNotificationTargetHref({ sessionId: "run-1", workspaceId: "space-1" }),
    ).toBe("/sessions/run-1?workspace=space-1");
  });

  it("deep-links ad-hoc run pushes straight to the session screen", () => {
    expect(getNotificationTargetHref({ sessionId: "session-9" })).toBe(
      "/sessions/session-9",
    );
    // sessionId beats a raw url so blocked/host_unknown taps never dead-end.
    expect(
      getNotificationTargetHref({ sessionId: "session-9", url: "/runs" }),
    ).toBe("/sessions/session-9");
  });

  it("prefers the work item destination over the session deep link", () => {
    expect(
      getNotificationTargetHref({
        workItemId: "task-456",
        workspaceId: "workspace-1",
        sessionId: "session-9",
      }),
    ).toBe("/work-items/task-456?workspace=workspace-1");
  });

  it("summarizes active execution states for the mobile planning shell", () => {
    expect(
      groupActiveTaskStatuses([
        {
          id: "1",
          identifier: "APP-1",
          title: "Implement auth",
          kind: "task",
          status: "in_progress",
        },
        {
          id: "2",
          identifier: "APP-2",
          title: "Review tests",
          kind: "task",
          status: "in_review",
        },
        {
          id: "3",
          identifier: "APP-3",
          title: "Need product input",
          kind: "task",
          status: "blocked",
        },
      ]),
    ).toEqual({
      inProgress: 1,
      inReview: 1,
      blocked: 1,
    });
  });

  it("builds the merged planning sections used by the mobile shell", () => {
    expect(
      buildPlanningSections({
        workspaces: [
          {
            id: "workspace-1",
            name: "Bob Builder",
            projectCount: 2,
            activeTaskCount: 3,
          },
        ],
        projects: [
          {
            id: "project-1",
            name: "Mobile Merge",
            key: "MOB",
            activeCount: 2,
            issueCount: 4,
            taskCount: 3,
          },
        ],
        workItems: [
          {
            id: "task-1",
            identifier: "MOB-12",
            title: "Ship mobile planning shell",
            kind: "task",
            status: "in_progress",
          },
          {
            id: "task-2",
            identifier: "MOB-13",
            title: "Fix iPad landscape",
            kind: "task",
            status: "blocked",
          },
        ],
        notifications: [
          {
            id: "notification-1",
            title: "Review ready",
            body: "Task is ready for review",
            read: false,
          },
          {
            id: "notification-2",
            title: "Artifact attached",
            body: null,
            read: true,
          },
        ],
      }),
    ).toEqual({
      heroWorkspace: {
        id: "workspace-1",
        name: "Bob Builder",
        projectCount: 2,
        activeTaskCount: 3,
      },
      featuredProjects: [
        {
          id: "project-1",
          name: "Mobile Merge",
          key: "MOB",
          activeCount: 2,
          issueCount: 4,
          taskCount: 3,
        },
      ],
      workPipeline: {
        active: [
          {
            id: "task-1",
            identifier: "MOB-12",
            title: "Ship mobile planning shell",
            kind: "task",
            status: "in_progress",
          },
        ],
        queued: [],
        review: [
          {
            id: "task-2",
            identifier: "MOB-13",
            title: "Fix iPad landscape",
            kind: "task",
            status: "blocked",
          },
        ],
        done: [],
      },
      recentWorkItems: [
        {
          id: "task-1",
          identifier: "MOB-12",
          title: "Ship mobile planning shell",
          kind: "task",
          status: "in_progress",
        },
        {
          id: "task-2",
          identifier: "MOB-13",
          title: "Fix iPad landscape",
          kind: "task",
          status: "blocked",
        },
      ],
      unreadNotifications: [
        {
          id: "notification-1",
          title: "Review ready",
          body: "Task is ready for review",
          read: false,
        },
      ],
      primaryAction: {
        id: "notification-1",
        source: "notification",
        title: "Review ready",
        subtitle: "Task is ready for review",
        ctaLabel: "Open inbox",
        href: "/notifications",
        tone: "accent",
      },
      attentionItems: [
        {
          id: "notification-1",
          source: "notification",
          title: "Review ready",
          subtitle: "Task is ready for review",
          badge: "Unread",
          href: "/notifications",
          tone: "accent",
        },
        {
          id: "task-2",
          source: "workItem",
          title: "Fix iPad landscape",
          subtitle: "MOB-13 · blocked",
          badge: "Blocked",
          href: "/work-items/task-2/workspace?workspace=workspace-1",
          tone: "danger",
        },
        {
          id: "task-1",
          source: "workItem",
          title: "Ship mobile planning shell",
          subtitle: "MOB-12 · in progress",
          badge: "In Progress",
          href: "/work-items/task-1/workspace?workspace=workspace-1",
          tone: "default",
        },
      ],
      projectTotals: {
        total: 1,
        active: 1,
        tasks: 3,
        issues: 4,
      },
      executionSummary: {
        inProgress: 1,
        inReview: 0,
        blocked: 1,
      },
    });
  });

  it("groups mobile work into explicit pipeline lanes", () => {
    expect(
      groupPlanningWorkItems([
        {
          id: "ready",
          identifier: "BOB-1",
          title: "Ready task",
          kind: "task",
          status: "ready",
        },
        {
          id: "active",
          identifier: "BOB-2",
          title: "Active task",
          kind: "task",
          status: "in_progress",
        },
        {
          id: "review",
          identifier: "BOB-3",
          title: "Review task",
          kind: "task",
          status: "in_review",
        },
        {
          id: "done",
          identifier: "BOB-4",
          title: "Done task",
          kind: "task",
          status: "done",
        },
      ]),
    ).toEqual({
      queued: [
        {
          id: "ready",
          identifier: "BOB-1",
          title: "Ready task",
          kind: "task",
          status: "ready",
        },
      ],
      active: [
        {
          id: "active",
          identifier: "BOB-2",
          title: "Active task",
          kind: "task",
          status: "in_progress",
        },
      ],
      review: [
        {
          id: "review",
          identifier: "BOB-3",
          title: "Review task",
          kind: "task",
          status: "in_review",
        },
      ],
      done: [
        {
          id: "done",
          identifier: "BOB-4",
          title: "Done task",
          kind: "task",
          status: "done",
        },
      ],
    });
  });
});

describe("proxy outage pushes", () => {
  it("deep-link a tap to Nodes, where the panel is", () => {
    expect(getNotificationTargetHref({ url: "/nodes" })).toBe("/nodes");
  });
});

describe("provider account pushes", () => {
  it("deep-link a tap to the account screen", () => {
    expect(getNotificationTargetHref({ url: "/providers/claude/accounts/0123456789abcdef" })).toBe(
      "/providers/claude/accounts/0123456789abcdef",
    );
    expect(getNotificationTargetHref({ url: "/providers" })).toBe("/providers");
    expect(getNotificationTargetHref({ url: "/providers/codex" })).toBe("/providers/codex");
  });

  it("keeps each identifier within one encoded segment", () => {
    expect(getNotificationTargetHref({ url: "/providers/claude/accounts/a%2Fb%3Fx" })).toBe(
      "/providers/claude/accounts/a%2Fb%3Fx",
    );
    for (const url of ["/providers/claude/accounts/", "/providers/claude/sessions/abc", "/providers/claude/accounts/%zz", "/providers/claude/accounts/a/b"]) {
      expect(getNotificationTargetHref({ url })).toBeNull();
    }
  });
});
