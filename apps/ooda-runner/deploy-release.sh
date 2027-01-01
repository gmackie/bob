#!/usr/bin/env bash
# Deploy the OODA runner on hetzner-bob as a release directory.
#
# The live runner does not run from the /home/bob/dev/gmacko-bob checkout that
# deploy-hetzner-bob.sh fast-forwards: a last-sorting systemd drop-in
# (zzzzzzzzzzzzzzzzzz-active-release.conf) points it at
# /opt/bob/releases/<name>-<sha12>, a shallow clone at one commit. Because the
# effective WorkingDirectory is the release, deploy-hetzner-bob.sh refuses.
# This script deploys in that shape:
#
#   1. clone the commit into a new release and install the runner's packages;
#   2. run the runner's typecheck and tests there (the service is untouched);
#   3. save the current drop-in under /root, point the drop-in at the release,
#      restart, check the service runs the release's source and is healthy;
#   4. file ForgeGraph's release receipt, so the PR's issues can close.
#
# Roll back: copy /root/ooda-runner-active-release.<previous>.conf back over
# the drop-in, `systemctl daemon-reload`, restart ooda-runner.
#
# Usage: deploy-release.sh --sha=<40-hex> --name=<KEY> --confirm=DEPLOY-OODA-RUNNER:<40-hex>
set -euo pipefail

HOST="${OODA_DEPLOY_HOST:-hetzner-bob}"
SHA=""; NAME=""; CONFIRM=""
for argument in "$@"; do
  case "$argument" in
    --sha=*) SHA="${argument#--sha=}" ;;
    --name=*) NAME="${argument#--name=}" ;;
    --confirm=*) CONFIRM="${argument#--confirm=}" ;;
    *) echo "Unknown argument: $argument" >&2; exit 2 ;;
  esac
done
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "--sha must be a full lowercase commit SHA" >&2; exit 2; }
[[ "$NAME" =~ ^[A-Za-z][A-Za-z0-9-]{0,40}$ ]] || { echo "--name must be a short key such as BOB-129" >&2; exit 2; }
[[ "$CONFIRM" == "DEPLOY-OODA-RUNNER:${SHA}" ]] || { echo "Invalid confirmation for ${SHA}" >&2; exit 2; }
REL="/opt/bob/releases/${NAME}-${SHA:0:12}"

echo "==> Building ${REL} on ${HOST}"
ssh "$HOST" bash -s -- "$REL" "$SHA" <<'BUILD'
set -euo pipefail
rel="$1"; sha="$2"
sudo -n install -d -o bob -g bob "$rel"
sudo -n -u bob bash -s -- "$rel" "$sha" <<'AS_BOB'
set -euo pipefail
rel="$1"; sha="$2"
export PATH="/nix/var/nix/profiles/default/bin:/home/bob/.local/bin:/usr/local/bin:/usr/bin:/bin"
cd "$rel"
if [ ! -d .git ]; then
  git init -q
  git remote add origin git@git.forgegraf.com:gmackie/bob.git
fi
git fetch -q --depth 1 origin "$sha"
git checkout -q --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = "$sha"
pnpm install --frozen-lockfile --filter @gmacko/ooda-runner...
pnpm --filter @gmacko/ooda-runner typecheck
pnpm --filter @gmacko/ooda-runner test
AS_BOB
BUILD

echo "==> Activating ${REL}"
ssh "$HOST" bash -s -- "$REL" <<'ACTIVATE'
set -euo pipefail
rel="$1"
dir=/etc/systemd/system/ooda-runner.service.d
dropin="$dir/zzzzzzzzzzzzzzzzzz-active-release.conf"
test -f "$rel/apps/ooda-runner/node_modules/tsx/dist/loader.mjs"
# A restart interrupts agent runs that the runner is supervising directly.
if ps -u bob -o args= | grep -E '(^|/)(claude|codex|grok)( |$)' | grep -v -E -- '--version( |$)' | grep -q .; then
  echo "Refusing: an agent run is in progress under bob; retry when it finishes" >&2
  exit 1
fi
previous="$(sed -n 's#^WorkingDirectory=/opt/bob/releases/\([^/]*\)/.*#\1#p' "$dropin" 2>/dev/null || true)"
if [ -n "$previous" ]; then
  sudo -n cp -a "$dropin" "/root/ooda-runner-active-release.${previous}.conf"
  echo "previous release ${previous}; saved its drop-in to /root/ooda-runner-active-release.${previous}.conf"
fi
budget_source="$(sed -n 's#^Environment=BOB_BUDGET_USAGE_SOURCE=\(.*\)$#\1#p' "$dropin" 2>/dev/null || true)"
sudo -n tee "$dropin" >/dev/null <<EOF
[Service]
WorkingDirectory=$rel/apps/ooda-runner
ExecStart=
ExecStart=/home/bob/.local/bin/node --import $rel/apps/ooda-runner/node_modules/tsx/dist/loader.mjs $rel/apps/ooda-runner/src/index.ts
${budget_source:+Environment=BOB_BUDGET_USAGE_SOURCE=$budget_source}
EOF
sudo -n systemctl daemon-reload
effective="$(systemctl show -p WorkingDirectory --value ooda-runner.service)"
[ "$effective" = "$rel/apps/ooda-runner" ] || { echo "Effective WorkingDirectory is ${effective}" >&2; exit 1; }
sudo -n systemctl restart ooda-runner.service
for _ in $(seq 1 30); do
  systemctl is-active --quiet ooda-runner.service && break
  sleep 1
done
systemctl is-active --quiet ooda-runner.service || { echo "ooda-runner did not start" >&2; exit 1; }
pid="$(systemctl show -p MainPID --value ooda-runner.service)"
# systemd reports the service active before the process enters its directory.
for _ in $(seq 1 10); do
  cwd="$(sudo -n readlink -f "/proc/${pid}/cwd" || true)"
  [ "$cwd" = "$rel/apps/ooda-runner" ] && break
  sleep 1
done
[ "$cwd" = "$rel/apps/ooda-runner" ] || { echo "Running process cwd is ${cwd}" >&2; exit 1; }
echo "ooda-runner ${pid} runs ${rel}"
for _ in $(seq 1 30); do
  curl -sf -m 5 http://127.0.0.1:3010/health >/dev/null && { echo "health check passed"; exit 0; }
  sleep 1
done
echo "ERROR: the new release is running but its health check fails. Roll back as described at the top of this script; the previous release was ${previous:-not recorded}" >&2
exit 1
ACTIVATE

echo "==> Filing the release receipt"
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# The service is already live, so a missing receipt is a warning, not a failed release.
(cd "$REPO_ROOT" && node scripts/file-service-receipt.mjs --service=runner --sha="$SHA") ||
  echo "WARNING: released, but no receipt was filed. Fix the cause, then run: node scripts/file-service-receipt.mjs --service=runner --sha=${SHA}" >&2
