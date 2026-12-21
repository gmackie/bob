import { describe, expect, it } from "vitest";
import { snapshot } from "@bob/ws/accounts/testing";

import { phoneProxyHost } from "./accounts-host-model";

const owner = { role: "owner", workspace: { id: "ws-1", name: "Home" } };
const member = { role: "member", workspace: { id: "ws-2", name: "Team" } };

describe("phoneProxyHost", () => {
  it("lets the owner of the selected workspace act once its heartbeat lists proxy accounts", () => {
    const host = phoneProxyHost([owner, member], "ws-1", snapshot());
    expect(host).toMatchObject({ workspaceId: "ws-1", isOwner: true, canManage: true });
    expect(host.note).toBeUndefined();
  });

  it("gives a non-owner no controls, even with a heartbeat", () => {
    const host = phoneProxyHost([owner, member], "ws-2", snapshot());
    expect(host.isOwner).toBe(false);
    expect(host.canManage).toBe(false);
    expect(host.note).toBeUndefined();
  });

  it("says why an owner has no controls yet", () => {
    expect(phoneProxyHost([owner], "ws-1", null).note).toMatch(/Waiting for the host's heartbeat/);
    const noProxy = { ...snapshot(), proxy: undefined };
    const host = phoneProxyHost([owner], "ws-1", noProxy);
    expect(host.canManage).toBe(false);
    expect(host.note).toMatch(/reports no proxy accounts/);
  });

  it("acts through no workspace when none is selected or the viewer is not a member", () => {
    expect(phoneProxyHost([owner], null, snapshot())).toMatchObject({ workspaceId: null, isOwner: false, canManage: false });
    expect(phoneProxyHost([owner], "ws-9", snapshot())).toMatchObject({ workspaceId: null, isOwner: false, canManage: false });
  });
});
