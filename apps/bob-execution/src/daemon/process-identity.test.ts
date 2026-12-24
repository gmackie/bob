import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { expect, it, vi } from "vitest";

import { processFingerprint, stopRecordedProcess } from "./process-identity.js";

it("refuses to declare stopped or signal an ambiguous orphan group", async () => {
  const kill = vi.fn(() => true as const);
  await expect(
    stopRecordedProcess(
      { pid: 123, fingerprint: "original" },
      { fingerprint: () => null, kill },
    ),
  ).rejects.toThrow("Orphan");
  expect(kill).toHaveBeenCalledExactlyOnceWith(-123, 0);
});
it("never kills a reused PID", async () => {
  const kill = vi.fn(() => true as const);
  await expect(
    stopRecordedProcess(
      { pid: 123, fingerprint: "original" },
      { fingerprint: () => "replacement", kill },
    ),
  ).rejects.toThrow("identity changed");
  expect(kill).not.toHaveBeenCalled();
});

function failWith(code: string): never {
  throw Object.assign(new Error(code), { code });
}
const recorded = { pid: 123, fingerprint: "original" };

it("treats a macOS group that holds only zombies as stopped", async () => {
  const kill = vi.fn(() => failWith("EPERM"));
  await stopRecordedProcess(recorded, {
    platform: "darwin",
    fingerprint: () => null,
    kill,
    groupHasLiveMembers: () => false,
  });
  expect(kill).toHaveBeenCalledExactlyOnceWith(-123, 0);
});
it("still refuses a macOS group with a live member it may not signal", async () => {
  await expect(
    stopRecordedProcess(recorded, {
      platform: "darwin",
      fingerprint: () => null,
      kill: () => failWith("EPERM"),
      groupHasLiveMembers: () => true,
    }),
  ).rejects.toThrow("Orphan");
});
it("fails closed when macOS group members cannot be listed", async () => {
  await expect(
    stopRecordedProcess(recorded, {
      platform: "darwin",
      fingerprint: () => null,
      kill: () => failWith("EPERM"),
      groupHasLiveMembers: () => {
        throw new Error("ps failed");
      },
    }),
  ).rejects.toThrow("ps failed");
});
it("keeps a permission error fatal on Linux", async () => {
  await expect(
    stopRecordedProcess(recorded, {
      platform: "linux",
      fingerprint: () => null,
      kill: () => failWith("EPERM"),
      groupHasLiveMembers: () => false,
    }),
  ).rejects.toThrow("EPERM");
});
it("accepts a process that exits just before it is signalled", async () => {
  const fingerprints = ["original", null];
  await stopRecordedProcess(recorded, {
    platform: "darwin",
    fingerprint: () => fingerprints.shift() ?? null,
    kill: () => failWith("EPERM"),
    groupHasLiveMembers: () => false,
  });
});

// A parent that never reaps: its child stays a zombie in its own group.
const zombieParent = `
import os, sys, time
pid = os.fork()
if pid == 0:
    os.setpgid(0, 0)
    os.execv("/bin/sleep", ["sleep", "60"])
print(pid, flush=True)
time.sleep(60)
`;
it.runIf(process.platform === "darwin")(
  "stops a real process whose parent never reaps it",
  async () => {
    const parent = spawn("/usr/bin/python3", ["-c", zombieParent], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      const [chunk] = (await once(parent.stdout, "data")) as [Buffer];
      const pid = Number(chunk.toString());
      await vi.waitFor(() => {
        const command = execFileSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
        expect(command.trim()).toBe("sleep 60");
      }, 10_000);
      const fingerprint = processFingerprint(pid);
      // Journals written before this check must still match.
      const identity = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "lstart=,command="], { encoding: "utf8" }).trim();
      expect(fingerprint).toBe(createHash("sha256").update(identity).digest("hex"));
      await stopRecordedProcess({ pid, fingerprint: fingerprint! });
      // It is a zombie now, and a restarted daemon must accept that too.
      expect(processFingerprint(pid)).toBeNull();
      await stopRecordedProcess({ pid, fingerprint: fingerprint! });
    } finally {
      parent.kill("SIGKILL");
    }
  },
  30_000,
);
