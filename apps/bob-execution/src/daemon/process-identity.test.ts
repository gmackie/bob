import { spawn } from "node:child_process";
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

const denied = () => {
  throw Object.assign(Error("kill EPERM"), { code: "EPERM" });
};

it("treats a denied signal as finished only when no live member remains", async () => {
  const stopped = { pid: 123, fingerprint: "original" };
  await expect(
    stopRecordedProcess(stopped, {
      fingerprint: () => null,
      kill: denied,
      groupHasLiveMembers: () => false,
    }),
  ).resolves.toBeUndefined();
  await expect(
    stopRecordedProcess(stopped, {
      fingerprint: () => null,
      kill: denied,
      groupHasLiveMembers: () => true,
    }),
  ).rejects.toThrow("EPERM");
});

it("accepts a process that exits just before it is signalled", async () => {
  const fingerprints = ["original", null, null, null];
  await expect(
    stopRecordedProcess(
      { pid: 123, fingerprint: "original" },
      {
        fingerprint: () => fingerprints.shift() ?? null,
        kill: denied,
        groupHasLiveMembers: () => false,
      },
    ),
  ).resolves.toBeUndefined();
});

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "stops a real process whose parent has not reaped it",
  async () => {
    // The parent never waits, so its exited child stays a zombie in its group.
    const parent = spawn(
      "/usr/bin/perl",
      [
        "-e",
        '$| = 1; my $p = fork; if (!$p) { setpgrp; print "$$\\n"; sleep 60; exit } sleep 60',
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    try {
      const [line] = await once(parent.stdout, "data");
      const pid = Number(String(line));
      const fingerprint = processFingerprint(pid) ?? "missing";
      expect(fingerprint).not.toBe("missing");
      await stopRecordedProcess({ pid, fingerprint });
      expect(processFingerprint(pid)).toBeNull();
    } finally {
      parent.kill("SIGKILL");
    }
  },
);
