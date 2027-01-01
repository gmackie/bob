import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Runs the real script against fake ssh, git and forge commands (BOB-250).
const script = resolve(dirname(fileURLToPath(import.meta.url)), "file-service-receipt.mjs");
const SHA = "a".repeat(40);
const HEAD = "b".repeat(40);
const INVOCATION = "c".repeat(32);
const LIVE = {
  cwd: "/opt/bob/releases/BOB-1-aaaaaaaaaaaa/apps/ooda-runner", source: SHA, intact: "yes", artifact: "d".repeat(64),
  health: "200", state: "active", before: INVOCATION, invocation: INVOCATION,
};
const PR = { id: "cs-1", title: "BOB-1 Fix", status: "merged", headSha: HEAD };

const EARLIER = ["0", "9"].map((n) => `${n.repeat(8)}-0000-4000-8000-000000000000`);

function run({ live = {}, prs = [PR], args = [], firstReceiptError = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "service-receipt-test-"));
  const fake = (name, body) => writeFileSync(join(dir, name), `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  const calls = join(dir, "calls");
  try {
    fake("ssh", `process.stdout.write(${JSON.stringify(Object.entries({ ...LIVE, ...live }).map(([k, v]) => `${k}=${v}`).join("\n"))})`);
    fake("git", `console.log(${JSON.stringify(HEAD)})`);
    fake("forge", `
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = args.includes("--file") ? JSON.parse(fs.readFileSync(args[args.indexOf("--file") + 1], "utf8")) : undefined;
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, file }) + "\\n");
if (file && !file.includedChangesetIds && ${JSON.stringify(firstReceiptError)}) { console.error(${JSON.stringify(firstReceiptError)}); process.exit(1); }
const config = { serviceName: "ooda-runner.service", healthUrl: "http://127.0.0.1:3010/health", evidenceSuite: "suite" };
console.log(JSON.stringify({
  target: [{ id: "target-1", name: "runner-systemd", config }], pr: ${JSON.stringify(prs)},
  evidence: { testRunId: "evidence-1", status: "passed" }, integration: { eventId: "event-1", ancestorEventIds: ["event-2"] },
}[args[0]]));`);
    const result = spawnSync(process.execPath, [script, "--service=runner", `--sha=${SHA}`, ...args], {
      encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FORGE_BIN: join(dir, "forge") },
    });
    const log = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    return { ...result, log, writes: log.filter(({ args: [command] }) => command === "evidence" || command === "integration") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("files one receipt tied to the running invocation", () => {
  const { status, log, writes, stderr } = run();
  assert.equal(status, 0, stderr);
  assert.equal(writes.length, 2);
  const evidence = writes[0].args;
  assert.equal(evidence[evidence.indexOf("--external-run-id") + 1], `hetzner-bob-systemd-${INVOCATION}:target-1:cs-1`);
  assert.deepEqual(writes[1].file, {
    kind: "manual_deploy", changesetId: "cs-1", expectedHeadSha: HEAD, evidenceId: "evidence-1", targetId: "target-1",
    invocationId: INVOCATION, artifact: `sha256:${LIVE.artifact}`,
  });
  // The repository's config file must never decide which app is changed.
  for (const { args } of log.filter(({ args: [command] }) => command === "target" || command === "pr"))
    assert.equal(args[args.indexOf("--app") + 1], "bob-services");
});

test("credits earlier PRs in a second receipt with fresh evidence", () => {
  const { status, writes } = run({ args: [`--include=${EARLIER}`] });
  assert.equal(status, 0);
  assert.deepEqual(writes.map(({ args }) => args[0]), ["evidence", "integration", "evidence", "integration"]);
  assert.equal(writes[1].file.includedChangesetIds, undefined);
  assert.deepEqual(writes[3].file.includedChangesetIds, EARLIER);
});

test("still credits earlier PRs when the newest one does not change the service", () => {
  const firstReceiptError = "status 503: Receipt could not be queued; verify the Kanbanger integration and retry";
  const { status, writes } = run({ args: [`--include=${EARLIER}`], firstReceiptError });
  assert.equal(status, 0);
  assert.deepEqual(writes.at(-1).file.includedChangesetIds, EARLIER);
  // Without earlier PRs, or for any other refusal, it is a failure.
  assert.equal(run({ firstReceiptError }).status, 1);
  assert.equal(run({ args: [`--include=${EARLIER}`], firstReceiptError: "status 409: External deployment is stale" }).status, 1);
});

test("checks --include before filing anything", () => {
  for (const include of ["52bc5327", Array(21).fill(EARLIER[0]).join(",")]) {
    const { status, log } = run({ args: [`--include=${include}`] });
    assert.equal(status, 1);
    assert.deepEqual(log, []);
  }
});

for (const [name, live] of Object.entries({
  "another commit is live": { source: "e".repeat(40) },
  "a released file was edited": { intact: "no" },
  "health fails": { health: "503" },
  "the service is down": { state: "failed" },
  "the service restarted during the checks": { invocation: "f".repeat(32) },
  "it does not run from a release folder": { cwd: "/home/bob/dev/gmacko-bob/apps/ooda-runner" },
  "the release could not be hashed": { artifact: "" },
})) {
  test(`records nothing when ${name}`, () => {
    const { status, writes, stderr } = run({ live });
    assert.equal(status, 1);
    assert.match(stderr, /No receipt filed/);
    assert.deepEqual(writes, []);
  });
}

test("records nothing in a dry run, or when the commit is not one merged PR", () => {
  assert.deepEqual(run({ args: ["--dry-run"] }).writes, []);
  for (const prs of [[], [PR, { ...PR, id: "cs-2" }], [{ ...PR, status: "open" }]]) {
    const { status, writes } = run({ prs });
    assert.equal(status, 1);
    assert.deepEqual(writes, []);
  }
});
