#!/usr/bin/env bash
set -euo pipefail

# Predeploy hook for the bob.blder.bot Cloudflare Worker.
#
# Applies any pending @bob/db forward SQL migrations to the production Postgres
# before `vinext-cloudflare deploy` (@vinext/cloudflare) ships the worker. CF Workers reach the DB via
# Hyperdrive at runtime; migrations run directly over Tailscale.
#
# Connection string resolution (first hit wins):
#   1. $DATABASE_URL (explicit override — CI, manual runs)
#   2. `forge db url --app <APP>`            (authoritative, current credential)
#   3. `forge secret get DATABASE_URL_LOCAL` (stored Tailscale-direct secret)
#
# Production uses production-migrate.ts to verify database identity, the
# historical ledger and reviewed schema coverage before applying pending SQL.
# The underlying runner (packages/bob/src/db/src/migrate.ts) is forward-only,
# idempotent, and advisory-locked, so re-running against an up-to-date DB is a
# safe no-op ("No pending migrations").

STAGE="${MIGRATE_STAGE:-production}"
APP="${MIGRATE_APP:-bob}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FG="${FG_BIN:-$HOME/.forgegraph/bin/fg}"

DB_URL="${DATABASE_URL:-}"
if [ -z "$DB_URL" ] && [ -x "$FG" ]; then
  DB_URL="$("$FG" db url --app "$APP" 2>/dev/null || true)"
  if [ -z "$DB_URL" ]; then
    # `forge secret` has no --app option: this folder's config selects the web app.
    DB_URL="$(cd "$REPO_ROOT/deploy/cloudflare/bob" && "$FG" secret get DATABASE_URL_LOCAL --stage "$STAGE" 2>/dev/null || true)"
  fi
fi

if [ -z "$DB_URL" ]; then
  echo "migrate-hetzner: could not resolve a database URL." >&2
  echo "  Set DATABASE_URL, or ensure '$FG db url --app $APP' resolves." >&2
  exit 1
fi

cd "$REPO_ROOT"
if [ "$STAGE" = "production" ]; then
  DATABASE_URL="$DB_URL" pnpm -F @bob/db migrate:production
else
  DATABASE_URL="$DB_URL" pnpm -F @bob/db migrate
fi
