import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Runs the real check against fake system commands (BOB-259).
const script = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/ooda-runner/assert-idle.sh");
const A = "91f393f8-6705-4cc9-8eda-b5e7514262b9";
const B = "34a7a060-8651-4011-a336-aba540dadef4";

function run({ bridges = "", agents = [], journal = [], runs = [], since = "Fri 2027-01-01 23:41:33 UTC", journalFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "assert-idle-"));
  const fake = (name, body) => writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  try {
    for (const [pid, , unit] of agents) {
      if (!unit) continue;
      mkdirSync(join(dir, "proc", pid), { recursive: true });
      writeFileSync(join(dir, "proc", pid, "cgroup"), `0::/system.slice/${unit}\n`);
    }
    writeFileSync(join(dir, "journal.txt"), journal.map((line) => `${line}\n`).join(""));
    writeFileSync(join(dir, "ps.txt"), agents.map(([pid, args]) => `${pid} ${args}\n`).join(""));
    fake("pgrep", `printf '%s' '${bridges}'; [ -n '${bridges}' ]`);
    fake("ps", `cat '${dir}/ps.txt'`);
    fake("systemctl", `echo '${since}'`);
    fake("journalctl", journalFails ? "exit 1" : `cat '${dir}/journal.txt'`);
    fake("find", runs.map((name) => `echo 'unfinished run ${name}'`).join("\n"));
    fake("sudo", 'shift; exec "$@"');
    return spawnSync("bash", ["-c", `set -euo pipefail; . '${script}'; assert_idle || exit 1; echo RESTART`], {
      encoding: "utf8", env: { PATH: `${dir}:${process.env.PATH}`, PROC_ROOT: join(dir, "proc"), IDLE_TRIES: "2", IDLE_WAIT: "0" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const allowed = (state) => { const r = run(state); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /RESTART/); };
const refused = (state, reason) => { const r = run(state); assert.equal(r.status, 1); assert.doesNotMatch(r.stdout, /RESTART/); assert.match(r.stderr, reason); };

test("allows a restart while only T3's own threads run", () => {
  allowed();
  allowed({
    agents: [["11", "codex app-server", "t3code-bob.service"], ["12", "/opt/bin/claude --print", "t3code-bob.service"], ["13", "claude --version", "ooda-runner.service"]],
    journal: [`[bob-gw] Claiming session ${A}: Plan`, `[bob-gw] Session ${A} completed`, `[bob-gw] Claiming session ${B}: Fix`, `[bob-gw] Session ${B} interrupted by user`],
  });
});
test("ignores an agent that ended during the check", () => allowed({ agents: [["14", "codex exec"]] }));

test("refuses while a Bob session is running, starting or adopted", () => {
  refused({ bridges: "21" }, /Bob run, process 21/);
  refused({ journal: [`[bob-gw] Claiming session ${A}: Plan`] }, new RegExp(`session ${A}`));
  refused({ journal: [`[bob-gw] Adopted live run ${B} (wrapper survived restart)`] }, new RegExp(`session ${B}`));
  refused({ journal: [`[runner] executing session ${B}`] }, new RegExp(`session ${B}`));
  refused({ journal: [`[bob-gw] Claiming session ${A}: about ${B}`, `[bob-gw] Session ${B} completed`] }, new RegExp(`session ${A}`));
  refused({ runs: [A] }, /unfinished run/);
});
test("refuses while an agent belongs to another service", () => {
  refused({ agents: [["15", "claude --print", "ooda-runner.service"]] }, /agent process 15 in ooda-runner\.service/);
  refused({ agents: [["16", "/home/bob/.local/bin/codex exec", "user@1000.service"]] }, /agent process 16/);
});
test("refuses when it cannot tell", () => {
  refused({ since: "" }, /no start time/);
  refused({ journalFails: true }, /could not check/);
});
