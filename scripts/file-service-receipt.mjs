#!/usr/bin/env node
/**
 * Tells ForgeGraph that a service released by hand is live (BOB-250).
 *
 * ooda-runner and bob-ws-gateway are deployed by their deploy-release.sh, not by
 * ForgeGraph. Without a signed receipt, the Kanbanger issues of the merged PRs
 * cannot close. This checks the running service, records the checks as evidence
 * and files the receipt. It stops before recording anything if a check fails.
 *
 * It uses the operator's own forge login (workspace owner or admin). Do not give
 * it a stored token.
 *
 * Usage: file-service-receipt.mjs --service=runner|gateway --sha=<merge commit>
 *          [--include=<changeset id>,...] [--dry-run]
 * --include credits up to 20 earlier merged PRs that this release contains.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// .forgegraph.yaml is not enough: every command names the app, so none can act on another one.
const APP = "bob-services";
const SERVICES = {
  runner: {
    target: "runner-systemd",
    node: "hetzner-bob",
    host: process.env.OODA_DEPLOY_HOST ?? "hetzner-bob",
    subdir: "apps/ooda-runner",
    // It runs from source, so the checkout must match the commit.
    source: 'git -c safe.directory="*" -C "$rel" rev-parse HEAD',
    intactCheck: "release files are unmodified",
    intact: 'test -z "$(git -c safe.directory="*" -C "$rel" status --porcelain --untracked-files=no)"',
    artifact: 'git -c safe.directory="*" -C "$rel" archive --format=tar HEAD | sha256sum',
  },
  gateway: {
    target: "gateway-systemd",
    node: "hetzner-master",
    host: process.env.WS_GATEWAY_DEPLOY_HOST ?? "root@hetzner-master",
    subdir: "apps/bob-ws-gateway",
    source: 'cat "$rel/SOURCE_COMMIT"',
    intactCheck: "release has a build",
    intact: 'test -s "$cwd/dist/index.js"',
    artifact: '(cd "$cwd/dist" && find . -type f -name "*.js" | LC_ALL=C sort | xargs sha256sum) | sha256sum',
  },
};

const fail = (message) => { throw new Error(message); };

function run(command, args, input) {
  const result = spawnSync(command, args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${args.slice(0, 3).join(" ")} failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  return result.stdout;
}
const FORGE = process.env.FORGE_BIN ?? join(homedir(), ".forgegraph/bin/fg");
const forge = (...args) => JSON.parse(run(FORGE, [...args, "--json"]));

function parseArgs(argv) {
  const options = { include: [] };
  for (const argument of argv) {
    const [, name, value] = /^--(service|sha|include)=(.+)$/.exec(argument) ?? [];
    if (argument === "--dry-run") options.dryRun = true;
    else if (name === "include") options.include = value.split(",").filter(Boolean);
    else if (name) options[name] = value;
    else fail(`Unknown argument: ${argument}`);
  }
  if (!Object.hasOwn(SERVICES, options.service ?? "")) fail("--service must be runner or gateway");
  if (!/^[0-9a-f]{40}$/.test(options.sha ?? "")) fail("--sha must be a full lowercase commit SHA");
  // ForgeGraph has the same limits, but would only refuse after the first receipt is filed.
  if (options.include.length > 20 || options.include.some((id) => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)))
    fail("--include takes up to 20 full changeset IDs, separated by commas");
  return options;
}

/** Reads the service on its host. The invocation is read twice, so a restart in between is noticed. */
function inspect(service, config) {
  const script = `set -euo pipefail
unit=$1; url=$2
show() { systemctl show "$unit" -p "$1" --value; }
invocation="$(show InvocationID)"; cwd="$(readlink -f "/proc/$(show MainPID)/cwd")"
rel="\${cwd%/${service.subdir}}"
code=000
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$url" || true)"
  [ "$code" = 200 ] && break
  sleep 1
done
echo "cwd=$cwd"
echo "source=$(${service.source})"
if ${service.intact}; then echo intact=yes; else echo intact=no; fi
echo "artifact=$(${service.artifact} | cut -d' ' -f1)"
echo "health=$code"
echo "state=$(show ActiveState)"
echo "before=$invocation"
echo "invocation=$(show InvocationID)"
`;
  const output = run("ssh", ["-o", "BatchMode=yes", service.host, "sudo", "-n", "bash", "-s", "--", config.serviceName, config.healthUrl], script);
  return Object.fromEntries(output.split("\n").filter((line) => line.includes("=")).map((line) => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

function verify(service, config, sha) {
  const live = inspect(service, config);
  const checks = {
    "service is active": live.state === "active",
    "runs from a release folder": live.cwd?.startsWith("/opt/bob/releases/") && live.cwd.endsWith(`/${service.subdir}`),
    "release is this commit": live.source === sha,
    [service.intactCheck]: live.intact === "yes",
    "health returns 200": live.health === "200",
    "did not restart during the checks": /^[0-9a-f]{32}$/.test(live.invocation ?? "") && live.before === live.invocation,
  };
  const failed = Object.keys(checks).filter((name) => !checks[name]);
  if (failed.length) fail(`No receipt filed. Failed: ${failed.join("; ")}`);
  if (!/^[0-9a-f]{64}$/.test(live.artifact ?? "")) fail("No receipt filed. Could not hash the release");
  return { ...live, passed: Object.keys(checks).length };
}

function file({ service, target, changeset, head, sha, include }) {
  const live = verify(service, target.config, sha);
  const evidence = forge("evidence", "push", "--changeset", changeset.id, "--suite", target.config.evidenceSuite,
    "--external-run-id", `${service.node}-systemd-${live.invocation}:${target.id}:${changeset.id}`,
    "--passed", `${live.passed}`, "--failed", "0", "--skipped", "0", "--total", `${live.passed}`);
  const evidenceId = evidence.testRunId ?? fail("ForgeGraph returned no evidence ID");
  const dir = mkdtempSync(join(tmpdir(), "service-receipt-"));
  try {
    const path = join(dir, "receipt.json");
    writeFileSync(path, JSON.stringify({
      kind: "manual_deploy", changesetId: changeset.id, expectedHeadSha: head, evidenceId, targetId: target.id,
      invocationId: live.invocation, artifact: `sha256:${live.artifact}`,
      ...(include?.length ? { includedChangesetIds: include } : {}),
    }));
    return forge("integration", "kanbanger", "receipt", "--file", path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const { service: name, sha, include, dryRun } = parseArgs(process.argv.slice(2));
  const service = SERVICES[name];
  // ForgeGraph matches a receipt on the PR's own head, which is the merge's second parent.
  const head = run("git", ["rev-parse", "--verify", `${sha}^2`]).trim();
  const target = forge("target", "list", "--app", APP, "--stage", "production").find((entry) => entry.name === service.target)
    ?? fail(`${APP} has no ${service.target} target`);
  const matches = forge("pr", "list", "--app", APP)
    .filter((entry) => entry.status === "merged" && [sha, head].includes(entry.headSha));
  if (matches.length !== 1) fail(`Expected one merged PR for ${sha.slice(0, 12)}, found ${matches.length}`);
  const release = { service, target, changeset: matches[0], head, sha };

  if (dryRun) {
    const live = verify(service, target.config, sha);
    console.log(`Dry run: all ${live.passed} checks pass for "${matches[0].title}" (invocation ${live.invocation}). Nothing filed.`);
    return;
  }
  try {
    console.log(`Filed the ${name} receipt for "${matches[0].title}": ${file(release).eventId}`);
  } catch (error) {
    // ForgeGraph records the release, then refuses a receipt for a PR that does not change this service.
    // The earlier PRs can still be credited. If the release was not recorded, that request is refused too.
    if (!include.length || !/could not be queued/i.test(error.message)) throw error;
    console.log(`"${matches[0].title}" got no receipt. That is expected if it does not change the ${name}.`);
  }
  if (!include.length) return;
  // Earlier PRs are credited by a second request, which needs fresh checks of the same release.
  const credited = file({ ...release, include });
  console.log(`Credited ${include.length} earlier PR(s): ${(credited.ancestorEventIds ?? []).join(", ")}`);
}

try { main(); } catch (error) {
  console.error(error.message);
  process.exit(1);
}
