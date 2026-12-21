#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
if [ "$#" -ne 1 ] || { [ "$1" != code ] && [ "$1" != schema ]; }; then
  echo "usage: build.sh code|schema" >&2
  exit 64
fi

# Each step's full output goes to a log, and only a failing step prints its
# tail. ForgeGraph's deploy journal keeps a bounded amount of output, and the
# Vite build's file list alone used to fill it, cutting off the error that
# failed the step ("run cf build preparation: exit status 1" with no reason).
logs=$(mktemp -d "${TMPDIR:-/tmp}/bob-cf-build.XXXXXX")
step() {
  local name=$1
  shift
  echo "==> $name"
  if ! "$@" >"$logs/$name.log" 2>&1; then
    echo "!!! $name failed; last 80 lines:" >&2
    tail -n 80 "$logs/$name.log" >&2
    exit 1
  fi
  tail -n 3 "$logs/$name.log"
}

step npm-ci npm ci --no-audit --no-fund
export PATH="$PWD/node_modules/.bin:$PATH"
echo "node $(node --version), npm $(npm --version)"
app=../../../apps/bob
if [ "$1" = schema ]; then
  step pnpm-install env ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm --dir "$app" install --frozen-lockfile
fi
step app-build pnpm --dir "$app" build
step prepare-worker node prepare-worker.mjs

if [ "$1" = schema ]; then
  step migrate sh -c "cd '$app' && python3 ../../scripts/migrate-production.py"
fi
