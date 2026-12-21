import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { buildAuditTrail } from "../audit-model";
import { AuditTrail } from "../audit-trail";
import { event } from "./events";
import { FAKE_TOKEN, NOW } from "./fixtures";

describe("audit trail view", () => {
  it("says so when nothing changed", () => {
    expect(renderToStaticMarkup(<AuditTrail entries={[]} canRevert />)).toContain("No changes recorded yet.");
  });

  const entries = buildAuditTrail({
    events: [
      event({ id: 2, accountId: "claude-real.person@example.com.json", after: { action: "credential_fields_set", ok: true, note: `key ${FAKE_TOKEN}` }, before: { note: null } }),
      event({ id: 1, after: { action: "session_affinity_release", ok: true, removed: 2 } }),
    ],
    policyChanges: [],
    accountName: () => "r…@example.com",
    now: NOW,
  });

  it("offers reverts to owners only, and never renders a token or an address", () => {
    const owner = renderToStaticMarkup(<AuditTrail entries={entries} canRevert revert={async () => ({ ok: true })} />);
    expect(owner).toContain("Put the fields back");
    expect(owner).toContain("Released its session bindings");
    expect(owner).not.toContain(FAKE_TOKEN);
    expect(owner).not.toContain("real.person");
    const viewer = renderToStaticMarkup(<AuditTrail entries={entries} canRevert={false} revert={async () => ({ ok: true })} />);
    expect(viewer).not.toContain("<button");
  });
});
