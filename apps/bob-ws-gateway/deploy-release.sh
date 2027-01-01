#!/usr/bin/env bash
# Deploy bob-ws-gateway on hetzner-master as a release directory.
#
# The live gateway does not run from /opt/bob/ws-gateway, which deploy.sh
# rsyncs into: last-sorting systemd drop-ins point it at
# /opt/bob/releases/ws-gateway-<name>-<sha12>/apps/bob-ws-gateway with a
# per-release env file of version labels. This script deploys in that shape:
#
#   1. export the commit into a new release and, on the host, install the
#      gateway's packages (Linux-native) and build it;
#   2. boot the bundle once with a dummy database to catch module errors;
#   3. apply pending migrations through the production guard (from here, over
#      Tailscale, as deploy.sh does);
#   4. add a drop-in that selects the release, restart, check health;
#   5. file ForgeGraph's release receipt, so the PR's issues can close.
#
# Roll back: remove the drop-in it names, `systemctl daemon-reload`, restart
# bob-ws-gateway. The shared /opt/bob/ws-gateway/.env is untouched.
#
# Usage: deploy-release.sh --sha=<40-hex> --name=<KEY> --confirm=DEPLOY-WS-GATEWAY:<40-hex>
set -euo pipefail

HOST="${WS_GATEWAY_DEPLOY_HOST:-root@hetzner-master}"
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
[[ "$NAME" =~ ^[A-Za-z][A-Za-z0-9-]{0,40}$ ]] || { echo "--name must be a short key such as BOB-121" >&2; exit 2; }
[[ "$CONFIRM" == "DEPLOY-WS-GATEWAY:${SHA}" ]] || { echo "Invalid confirmation for ${SHA}" >&2; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
git -C "$REPO_ROOT" cat-file -e "${SHA}^{commit}" || { echo "Commit ${SHA} is not in this checkout; fetch it first" >&2; exit 1; }
PNPM_VERSION="$(git -C "$REPO_ROOT" show "${SHA}:package.json" | sed -n 's/.*"packageManager": *"pnpm@\([0-9.]*\).*/\1/p')"
[ -n "$PNPM_VERSION" ] || { echo "No pnpm version in package.json packageManager" >&2; exit 1; }
REL="/opt/bob/releases/ws-gateway-${NAME}-${SHA:0:12}"

echo "==> Exporting ${SHA:0:12} to ${HOST}:${REL}"
git -C "$REPO_ROOT" archive --format=tar "$SHA" | ssh "$HOST" bash -c "'set -euo pipefail; rm -rf \"$REL\"; mkdir -p \"$REL\"; tar -x -C \"$REL\"; echo $SHA > \"$REL/SOURCE_COMMIT\"'"

echo "==> Installing and building on the host (pnpm ${PNPM_VERSION})"
ssh "$HOST" bash -s -- "$REL" "$PNPM_VERSION" <<'BUILD'
set -euo pipefail
rel="$1"; pnpm_version="$2"
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
pnpm() { corepack "pnpm@${pnpm_version}" "$@"; }
cd "$rel"
pnpm install --frozen-lockfile --config.allow-unused-patches=true --filter @bob/ws-gateway... 2>&1 | tail -3
pnpm --filter @bob/ws-gateway build 2>&1 | tail -3
cd apps/bob-ws-gateway
out="$(DATABASE_URL="postgres://smoke:smoke@127.0.0.1:1/smoke" WS_GATEWAY_PORT=0 timeout 8 node dist/index.js 2>&1 || true)"
if echo "$out" | grep -qiE "Dynamic require of|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|SyntaxError|is not supported"; then
  echo "ERROR: the bundle fails to initialize on the host" >&2
  echo "$out" | grep -iE "Dynamic require of|Cannot find module|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|SyntaxError|is not supported" | head -3 >&2
  exit 1
fi
echo "bundle boots clean on the host"
BUILD

echo "==> Applying pending DB migrations"
"${REPO_ROOT}/scripts/migrate-hetzner.sh"

echo "==> Activating ${REL}"
ssh "$HOST" bash -s -- "$REL" "$SHA" "$NAME" <<'ACTIVATE'
set -euo pipefail
rel="$1"; sha="$2"; name="$3"
dir=/etc/systemd/system/bob-ws-gateway.service.d
env_file="/opt/bob/env/gateway-release-${name}-${sha:0:12}.env"
umask 077
printf 'APP_VERSION=%s\nOTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=%s"\n' "$sha" "$sha" > "$env_file"
# The drop-in must sort after every existing one to take effect.
last="$(ls "$dir" | sort | tail -1)"
zs="$(printf '%s' "$last" | sed -E 's/^(z*).*/\1/')"
dropin="$dir/${zs}z-${name}-release.conf"
cat > "$dropin" <<EOF
[Service]
WorkingDirectory=$rel/apps/bob-ws-gateway
EnvironmentFile=$env_file
EOF
systemctl daemon-reload
effective="$(systemctl show -p WorkingDirectory --value bob-ws-gateway)"
[ "$effective" = "$rel/apps/bob-ws-gateway" ] || { echo "Effective WorkingDirectory is ${effective}; removing ${dropin}" >&2; rm -f "$dropin"; systemctl daemon-reload; exit 1; }
systemctl restart bob-ws-gateway
port="${WS_GATEWAY_PORT:-3003}"
for _ in $(seq 1 20); do
  curl -sf "http://localhost:${port}/health" >/dev/null && break
  sleep 1
done
if ! curl -sf "http://localhost:${port}/health"; then
  echo "Health failed; rolling back ${dropin}" >&2
  journalctl -u bob-ws-gateway -n 20 --no-pager >&2
  rm -f "$dropin"; systemctl daemon-reload; systemctl restart bob-ws-gateway
  exit 1
fi
echo
echo "bob-ws-gateway runs ${rel}. Roll back: rm ${dropin} && systemctl daemon-reload && systemctl restart bob-ws-gateway"
ACTIVATE

echo "==> Filing the release receipt"
# The service is already live, so a missing receipt is a warning, not a failed release.
(cd "$REPO_ROOT" && node scripts/file-service-receipt.mjs --service=gateway --sha="$SHA") ||
  echo "WARNING: released, but no receipt was filed. Fix the cause, then run: node scripts/file-service-receipt.mjs --service=gateway --sha=${SHA}" >&2
