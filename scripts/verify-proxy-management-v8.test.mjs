import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bob talks to CLIProxyAPI's management API on /v8 only.
 *
 * Upstream retires the built-in /v0/management endpoints on 2027-01-01 00:00
 * UTC. Every call Bob makes goes through apps/ooda-runner/src/proxy-management.ts,
 * which owns the /v8/management prefix. A /v0/management path anywhere else in
 * source or ops docs is a call that will stop working, so it fails CI.
 *
 * Plans are history and keep whatever they recorded at the time.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RETIRED = /\/v0\/management\b/;
const THIS_FILE = "scripts/verify-proxy-management-v8.test.mjs";
// Where a management call or its runbook can live.
const ROOTS = ["apps", "packages", "scripts", "deploy", "docs/ops"];

function currentFiles() {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...ROOTS],
    { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(out.split("\0"))].filter(
    (file) =>
      file &&
      file !== THIS_FILE &&
      /\.(?:[cm]?[jt]sx?|md|sh|ya?ml|service|toml)$/.test(file) &&
      existsSync(resolve(repositoryRoot, file)),
  );
}

test("no source or ops doc calls the retired /v0/management API", () => {
  const files = currentFiles();
  assert.ok(files.length > 100, "file discovery found almost nothing; the guard would pass vacuously");

  const violations = [];
  for (const file of files) {
    const lines = readFileSync(resolve(repositoryRoot, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (RETIRED.test(line)) violations.push(`${file}:${index + 1}  ${line.trim()}`);
    });
  }

  assert.deepEqual(
    violations,
    [],
    "\n\nCLIProxyAPI retires /v0/management on 2027-01-01. Use the v8 route through " +
      "apps/ooda-runner/src/proxy-management.ts instead.\n\nFound:\n  " +
      violations.join("\n  ") +
      "\n",
  );
});

test("the management client owns the v8 prefix", () => {
  const client = readFileSync(resolve(repositoryRoot, "apps/ooda-runner/src/proxy-management.ts"), "utf8");
  assert.match(client, /MANAGEMENT_PREFIX = "\/v8\/management"/);
});
