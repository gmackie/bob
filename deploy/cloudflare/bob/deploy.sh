#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
bash build.sh code
exec ../../../scripts/retry-cloudflare-command.sh npm run deploy:worker -- "$@"
