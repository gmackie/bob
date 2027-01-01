# Bob production deployment

**Launch target: Cloudflare Workers** at `https://bob.blder.bot`.

Bob's production web + API runs as a Vinext app on Cloudflare Workers, not on a
Node/VPS host. The `apps/bob-server` package is a **desktop/local wrapper only**
(PGlite-backed, auth-gated reverse proxy for Electron packaging). Do not use the
legacy VPS/nginx/systemd paths for production.

## Architecture

| Layer | Target | Notes |
|-------|--------|-------|
| Web + API | CF Worker `blder-bot` @ `bob.blder.bot` | `deploy/cloudflare/bob` |
| Database | Hetzner Postgres via Hyperdrive | `hetzner-master`, binding in wrangler |
| Realtime | `bob-ws-gateway` @ `ws.blder.bot` | systemd on `hetzner-master` |
| Agent runner | `ooda-runner` / execution daemon | `hetzner-bob` / `labnuc` |
| Auth hub | CF Worker @ `blder.bot` | `apps/blder` (shared `.blder.bot` cookies) |

## Deploy web (production)

From a Tailscale-connected host (for schema migrations) or CI (code-only):

```bash
# 1. Apply pending DB migrations (skipped in CI — run manually when schema changes)
cd apps/bob && pnpm predeploy
# or: DATABASE_URL=$(forge db url --app bob) pnpm -F @bob/db migrate

# 2. Ship the Worker from apps/bob after installing the workspace
BOB_DEPLOY_COMMIT=<full-commit-sha> bash ../../deploy/cloudflare/bob/deploy.sh
```

CI (`.forgejo/workflows/ci.yml`) runs step 2 automatically on `master` after
tests pass. The `predeploy` hook is skipped in CI because it needs Tailscale to
reach production Postgres.

That CI job is the one production deploy for a merge. It stamps the Worker with
`FG_COMMIT_HASH`, checks `/api/health`, and reports the deploy to ForgeGraph
(`scripts/forgegraph-deploy-report.sh`), so `forge deploy history --stage
production` shows the merged commit as active. Do not follow a merge with
`forge deploy create production`: it rebuilds the same commit on hetzner-master.
Use the ForgeGraph target only for schema releases (below) and rollbacks.

Always name the target: `forge deploy create production --target production-cf
--ref <full sha> --wait`. Run `forge deploy` and `forge secret`
from `deploy/cloudflare/bob`, whose config selects the web app `bob`; the root
config selects `bob-services`. The stage also lists `coordinator-systemd` with
`deliveryMode: manual`. Without `--target`, ForgeGraph tries to build it as a
nix flake, which this repo does not have, so it fails with `flake.nix does not
exist`.

ooda-runner, bob-ws-gateway and Hermes belong to the ForgeGraph app `bob-services`
(BOB-250). Hermes receipts are filed by hand; see `apps/hermes-shepherd/README.md`.
For the other two, `deploy-release.sh` files a signed receipt once the service is
healthy, which lets the PR's Kanbanger issues close. It needs your own forge
login as workspace owner or admin. If it warns that no receipt was filed, the
release is still live; fix the cause and run the command it prints. When one
release contains several merged PRs, add `--include=<changeset id>,...` for the
earlier ones that change the same service.

The ForgeGraph `production-cf` target performs the guarded migration as the
final step of `deploy/cloudflare/bob/build.sh schema` on the Tailscale-connected
deployment node, before the `cf` upload. `scripts/migrate-production.py` obtains Bob's
production direct URL from the node's scoped agent secret broker and passes it
only to the migration subprocess. Credentials are never stored in the checkout.
A broker, database, schema, ledger, or migration failure stops the build and
therefore prevents worker upload.

The production guard requires database/role `bob`, all 43 historical source
migration hashes through `0035`, and the reviewed identity schema. Only
`0034_plan_draft_kanbanger_issue.sql`, `0036_canonical_auth_foreign_keys.sql`, and
`0037_mcp_oauth.sql` may be newly applied; adding another
migration requires reviewing the guard's roster. It takes the ordinary migration
advisory lock, preserves identity rows and foreign-key behavior, and rolls back
if canonical identity coverage is incomplete. The existing code-only Forgejo
job does not apply schema migrations; use the guarded ForgeGraph target for
schema releases.

**Known issue (2026-12-21): the `production-cf` migrate step cannot get its
database URL.** ForgeGraph's agent secret broker (`/api/agent/secrets`) answers
`503 Stage secret bundle unavailable` for Bob's production stage, both to the
stage node (hetzner-master) and to the build node (hetzner-build, while it
holds a deploying deployment). The bundle read is in ForgeGraph's stage-secret
custody path (`apps/web/src/lib/stage-secret-bundle.ts`), not in this repo. With
the build now printing each failing step, a release shows npm-ci, pnpm-install,
app-build and prepare-worker passing and `migrate` failing with "Guarded
production migration failed". Until the broker serves the stage again, apply a
schema migration from a checkout of the commit with the same guard, then let CI
deploy the code:

```bash
DATABASE_URL="$(fg db url --app bob)" PGOPTIONS="-c lock_timeout=10s" \
  pnpm -F @bob/db migrate:production
```

Run it before opening the PR that needs the migration: a green PR merges and
deploys on its own. A new migration must also be added to the guard's roster in
`packages/bob/src/db/src/production-migrate.ts` (and its test).

Required repo secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.

The Hermes console proxy additionally requires the Worker secret
`HERMES_PROXY_ORIGIN_TOKEN`. It is a dedicated high-privilege credential used
only between the authenticated Bob Worker and the nginx `auth_request`
boundary. Keep the existing `HERMES_ORIGIN_TOKEN` separate and narrowly scoped
to notification delivery. `HERMES_OPERATOR_USER_IDS` is a comma-separated
allowlist of Bob user IDs permitted to open or operate Hermes; it fails closed
when unset.

## Configuration

Vinext reads `apps/bob/wrangler.jsonc` at build time. The deploy script runs
`cf migrate` against the generated Worker configuration after each build.

Integration configuration is validated when Node starts or a Worker invocation
receives its bindings. Settings > Integrations and authenticated
`GET /api/integrations/configuration` read the same credential-free status snapshot.
Validation is local and does not test provider connectivity. Stripe billing and
paid-plan enforcement require `BOB_STRIPE_ENABLED=true`, valid API/webhook keys,
and at least one configured paid-plan price. See `.env.example` for field names
and disable overrides. This code change needs no database migration or live
OAuth setup.

- Route: `bob.blder.bot` (custom domain)
- `FRONTEND_URL`: `https://bob.blder.bot`
- `GATEWAY_URL` / `GATEWAY_PUBLIC_URL`: `https://ws.blder.bot`
- Hyperdrive binding → Hetzner Postgres

Do not add a second `wrangler.jsonc` under `apps/bob/src/` — vinext reads the
app-root file only.

## What is NOT production

- `deploy/setup-vps.sh`, `deploy/nginx-bob.conf`, `deploy/bob-nextjs-hosted.service`
  — removed. These described an abandoned Node/VPS path (`claude.gmac.io`,
  Next.js hosted mode) that conflicts with the CF Workers launch target.
- `apps/bob-server` — local desktop shell only (`BOB_BUILD_TARGET=node`, PGlite).
- `apps/bob` with `BOB_BUILD_TARGET=node` — build-time target for bob-server, not prod.

## Supporting services

Deploy separately (not via wrangler):

- WS gateway: `apps/bob-ws-gateway/deploy.sh` → `hetzner-master`. It also
  applies pending migrations through the production guard
  (`scripts/migrate-hetzner.sh`), so run it after a merge that adds one.
- Execution daemon: `apps/bob-execution/deploy-hetzner-bob.sh` → `hetzner-bob`
- OODA runner on `hetzner-bob` (Bob's agent runner):
  `apps/ooda-runner/deploy-release.sh --sha=<sha> --name=<KEY> --confirm=DEPLOY-OODA-RUNNER:<sha>`.
  The service runs from a release directory under `/opt/bob/releases/`, chosen
  by a systemd drop-in, so `deploy-hetzner-bob.sh` (which fast-forwards the
  home checkout) refuses. The release script prints how to roll back.
- OODA runner on `labnuc`: `apps/ooda-runner/deploy-labnuc.sh`
- Budget collector on `labnuc`: `apps/ooda-runner/deploy-budget-collector.sh labnuc`
- Inference proxy (CLIProxyAPI) on `labnuc`: from the fork repository, per its
  `FORK.md` (build, stage on port 18317, `scripts/deploy-labnuc.sh`, verify)

ForgeGraph keeps the stages and targets on its server. List them with
`forge target list --app bob-services` (or `--app bob` for the web app).
