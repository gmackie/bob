#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
if [ "$#" -ne 1 ] || { [ "$1" != code ] && [ "$1" != schema ]; }; then
  echo "usage: build.sh code|schema" >&2
  exit 64
fi

npm ci --no-audit --no-fund
export PATH="$PWD/node_modules/.bin:$PATH"
app=../../../apps/bob
if [ "$1" = schema ]; then
  ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm --dir "$app" install --frozen-lockfile
fi
pnpm --dir "$app" build
node prepare-worker.mjs

if [ "$1" = schema ]; then
  (cd "$app" && python3 ../../scripts/migrate-production.py)
fi
