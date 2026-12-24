import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

import type { ProcessIdentity } from "./durable-journal.js";

/** Signal 0 includes zombies on Linux: only non-exited group members can
 * still execute work. Keep unreadable /proc state as an error, never success. */
function linuxGroupHasLiveMembers(groupId: number): boolean {
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      if (
        Number(fields[2]) === groupId &&
        fields[0] !== "Z" &&
        fields[0] !== "X"
      )
        return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

/** macOS answers EPERM, not ESRCH, when a group holds only zombies. A failed
 * listing throws, so an unknown group is never taken for a stopped one. */
function darwinGroupHasLiveMembers(groupId: number): boolean {
  return execFileSync("/bin/ps", ["-A", "-o", "pgid=,stat="], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .split("\n")
    .some((line) => {
      const [group, state] = line.trim().split(/\s+/);
      return Number(group) === groupId && !state?.startsWith("Z");
    });
}

function groupHasLiveMembers(groupId: number): boolean {
  if (process.platform === "linux") return linuxGroupHasLiveMembers(groupId);
  if (process.platform === "darwin") return darwinGroupHasLiveMembers(groupId);
  return true;
}

export function processFingerprint(pid: number): string | null {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      if (fields[0] === "Z" || fields[0] === "X") return null;
      return `${fields[19]}:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  if (process.platform === "darwin") {
    try {
      const row = execFileSync(
        "/bin/ps",
        ["-ww", "-p", String(pid), "-o", "stat=,lstart=,command="],
        { encoding: "utf8" },
      ).trim();
      // A zombie's command becomes <defunct>, which would look like another
      // process. Hash only the start time and command, as recorded journals do.
      const identity = row.replace(/^\S+\s+/, "");
      return row && !row.startsWith("Z")
        ? createHash("sha256").update(identity).digest("hex")
        : null;
    } catch (error) {
      if ((error as { status?: number }).status === 1) return null;
      throw error;
    }
  }
  throw Error("Process recovery unsupported on this platform");
}
export async function stopRecordedProcess(
  identity: ProcessIdentity,
  deps: {
    fingerprint: (pid: number) => string | null;
    kill: (pid: number, signal: NodeJS.Signals | 0) => unknown;
    groupHasLiveMembers?: (pid: number) => boolean;
    platform?: NodeJS.Platform;
  } = {
    fingerprint: processFingerprint,
    groupHasLiveMembers,
    kill: (pid: number, signal: NodeJS.Signals | 0) =>
      process.kill(pid, signal),
  },
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  /** "unsignalable" may be a group of zombies or one we have no right to signal;
   * the exit check below tells them apart by listing its members. */
  const signalGroup = (signal: NodeJS.Signals | 0) => {
    try {
      deps.kill(-identity.pid, signal);
      return "sent";
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ESRCH") return "gone";
      if (code === "EPERM" && platform === "darwin") return "unsignalable";
      throw error;
    }
  };
  const groupExists = () =>
    signalGroup(0) !== "gone" &&
    (deps.groupHasLiveMembers?.(identity.pid) ?? true);
  const current = deps.fingerprint(identity.pid);
  if (current === null) {
    if (groupExists())
      throw Error("Orphan process group requires explicit recovery");
    return;
  }
  if (current !== identity.fingerprint)
    throw Error("Process identity changed; explicit recovery required");
  signalGroup("SIGTERM");
  const end = Date.now() + 5000;
  while (
    Date.now() < end &&
    deps.fingerprint(identity.pid) === identity.fingerprint
  )
    await new Promise((r) => setTimeout(r, 25));
  // The group may retain descendants after its leader exits. Only signal while
  // the recorded leader still matches; an ambiguous orphan group requires an operator.
  const after = deps.fingerprint(identity.pid);
  if (after === identity.fingerprint) {
    signalGroup("SIGKILL");
  } else if (after !== null)
    throw Error("Process identity changed during recovery");
  const deadline = Date.now() + 5000;
  while (
    deps.fingerprint(identity.pid) === identity.fingerprint ||
    groupExists()
  ) {
    if (Date.now() > deadline) throw Error("Process exit unconfirmed");
    await new Promise((r) => setTimeout(r, 25));
  }
}
