import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bob never handles an inference-proxy account's tokens.
 *
 * - The proxy's credential download route returns an account's tokens. Bob
 *   reads routing fields from the token-free credential list instead, so the
 *   route's path appears nowhere in Bob's source or ops docs.
 * - The proxy's api-call route sends an account's token to whatever URL the
 *   body names. Only the runner's management client may build that body, and
 *   only for the two fixed Codex reset-credit endpoints written there. The
 *   relay carries action names, never URLs.
 *
 * Tests next to the management client may name the route and the endpoints to
 * assert exactly those calls. Plans are history and are not checked.
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const THIS_FILE = "scripts/verify-proxy-no-token-routes.test.mjs";
const ROOTS = ["apps", "packages", "scripts", "deploy", "docs/ops"];
const DOWNLOAD = ["credentials", "download"].join("/");
const API_CALL = /requests\/api-call/;
const UPSTREAM = /backend-api\/wham/;
const MANAGEMENT_CLIENT = "apps/ooda-runner/src/proxy-management.ts";
const RUNNER_TEST = /^apps\/ooda-runner\/src\/[^/]+\.test\.ts$/;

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
      /\.(?:[cm]?[jt]sx?|md|sh|ya?ml|service|toml|json|go|py)$/.test(file) &&
      existsSync(resolve(repositoryRoot, file)),
  );
}

function scan(files, matches) {
  const violations = [];
  for (const file of files) {
    const lines = readFileSync(resolve(repositoryRoot, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      if (matches(line)) violations.push(`${file}:${index + 1}  ${line.trim().slice(0, 160)}`);
    });
  }
  return violations;
}

const files = currentFiles();

test("file discovery found the source tree", () => {
  assert.ok(files.length > 100, "file discovery found almost nothing; the guards would pass vacuously");
  assert.ok(files.includes(MANAGEMENT_CLIENT), "the runner's management client moved; update this guard");
});

test("nothing in Bob names the proxy's credential download route", () => {
  const violations = scan(files, (line) => line.includes(DOWNLOAD));
  assert.deepEqual(
    violations,
    [],
    "\n\nThat route returns an account's tokens. Read routing fields from the credential list instead.\n\nFound:\n  " +
      violations.join("\n  ") +
      "\n",
  );
});

test("only the runner's management client builds api-call requests", () => {
  const outside = files.filter((file) => file !== MANAGEMENT_CLIENT && !RUNNER_TEST.test(file));
  const violations = scan(outside, (line) => API_CALL.test(line) || UPSTREAM.test(line));
  assert.deepEqual(
    violations,
    [],
    "\n\nThe api-call route sends an account's token to any URL. Only the two fixed endpoints in " +
      `${MANAGEMENT_CLIENT} may use it.\n\nFound:\n  ` +
      violations.join("\n  ") +
      "\n",
  );
});

test("the management client names exactly two fixed upstream endpoints", () => {
  const client = readFileSync(resolve(repositoryRoot, MANAGEMENT_CLIENT), "utf8");
  const urls = [...client.matchAll(/https:\/\/[^"'`\s]+/g)].map((match) => match[0]);
  assert.deepEqual(urls.sort(), [
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
    "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume",
  ]);
});
