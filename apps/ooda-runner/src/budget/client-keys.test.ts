import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { bobClientKeysFromEnv, callerFingerprints, clientFingerprint } from "./client-keys";

describe("Bob's client keys", () => {
  it("groups the keys by caller; a server-side key never counts as a run", () => {
    const keys = bobClientKeysFromEnv({
      CLIPROXY_API_KEY: "sk-runner",
      BOB_BUDGET_BOB_API_KEYS: "sk-review, sk-runner, sk-inference",
      CLIPROXY_INFERENCE_API_KEY: "sk-inference",
      BOB_BUDGET_SERVER_API_KEYS: "sk-other-host-inference",
    });
    expect(keys).toEqual({ bob: ["sk-runner", "sk-review"], server: ["sk-inference", "sk-other-host-inference"] });
    expect(bobClientKeysFromEnv({})).toEqual({ bob: [], server: [] });
  });

  it("reports only lowercase hex SHA-256 fingerprints of the exact key string", () => {
    expect(clientFingerprint("sk-runner")).toBe(createHash("sha256").update("sk-runner").digest("hex"));
    const wire = callerFingerprints({ bob: ["sk-runner", "sk-runner"], server: ["sk-inference"] });
    expect(wire.bob).toHaveLength(1);
    for (const fp of [...wire.bob, ...wire.server]) expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(wire)).not.toContain("sk-");
  });
});
