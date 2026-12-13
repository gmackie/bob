# Bob release coordination for Atlas and Runway

[BOB-133](https://tasks.gmac.io/gmacko/issue/BOB-133) changes the coordinator worker.
[The wider cutover inventory](../../../docs/BOB-133-cutover.md) covers other writers.
GitHub is reserved for PRs from other agents. Only canonical Forgejo PRs at
`https://git.forgegraf.com/owner/repo/pulls/number` can advance this release driver.
The coordinator ignores GitHub attachments and rejects GitHub release credentials.
No database migration is required. Existing legacy repository identities are
rejected. Reconcile their outstanding commands on the original host before switching.

## Configure the worker

Keep one active coordinator and one release writer. Use Node 26.13.1 and run
`npm ci` and `npm run verify` here. For the Cloudflare executor run `npm ci`
and `npm test` in `cloudflare/`. Keep `autoMergeDefault` disabled for the canary.
Replace each reviewed target's integration ID with `forgejo` in context, execution
bindings and managed assignment grants together. Reapprove changed grants.
An opaque repository ID must map to its real Forgejo owner/repository. A qualified
name cannot be remapped. Verify the project, environment and issue allowlists.

The systemd worker reads `/etc/bob/coordination/edge.env`. Set
`BOB_RELEASE_CONFIG=/etc/bob/coordination/release.json` there only after
review. Use an operator-owned file readable only by the worker. The following
is a shape with placeholders. Supply credentials through the secret manager.
No service URLs come from work items.

```json
{
  "forgejo": { "instanceUrl": "https://git.forgegraf.com", "token": "<repository-scoped credential>" },
  "repositories": { "atlas": "gmackie/atlas", "runway": "gmackie/flightdeck" },
  "delivery": {
    "workspaceId": "<exact Bob workspace>",
    "policyAudience": "<registered HTTPS Gatekeeper audience>",
    "grantsFile": "/run/bob/production-grants.json",
    "targets": {
      "atlas": {
        "repositoryId": "<Runway repository ID for Atlas>",
        "planId": "<published Atlas plan ID>",
        "planRevision": "<sha256 digest of the approved Atlas plan>",
        "stagingEnvironmentId": "<Atlas staging environment>",
        "productionEnvironmentId": "<Atlas production environment>"
      },
      "runway": {
        "repositoryId": "<Runway repository ID for Flightdeck>",
        "planId": "runway-launch",
        "planRevision": "<sha256 digest of the approved Runway plan>",
        "stagingEnvironmentId": "<Runway staging environment>",
        "productionEnvironmentId": "<Runway production environment>"
      }
    }
  }
}
```

Limit Forgejo privileges to the selected repositories, checks, statuses, PRs,
comments and authorized merges. A human approval can satisfy the independent
review requirement. Only supply the optional `forgejo.reviewToken` for a separately
authorized reviewer with access to read their own identity. Forgejo branch protection must enforce all required checks.
Incomplete or inconsistent pagination blocks automation. Keep the review credential separate from the source credential.

## Provide independent release evidence

The operator's credential broker must atomically refresh `grantsFile` before
expiry. Restrict it to the worker and keep it outside the checkout. It has four
keys. The first three hold separate short-lived Nathan access tokens from
`https://id.gmac.io/api/auth` for the same subject.

| Key | Audience | Required permission |
| --- | --- | --- |
| atlas | https://atlas.gmac.io/mcp | atlas:read |
| runway | https://runway.gmac.io/mcp | flightdeck:read |
| policy | Registered production Gatekeeper audience | authzen:evaluate |
| flights | Map keyed by product and exact Forgejo merge SHA | Reviewed runId and production subjectDigest |

For example, `flights.runway[mergeSha]` must contain
`{"runId":"<approved flight>","subjectDigest":"<sha256 digest>"}`.
Obtain these pins independently from the reviewed promotion. Never infer them
from the latest flight or an agent's report. The file is reread on each observation.
The local claim check prevents accidental routing. Both services remain responsible
for signature verification, session validity and current authorization.

Atlas must serve the authenticated Backstage System in namespace `gmacko`
with the exact upstream repository, mono repository and product path.
Runway must return a successful flight for the pinned plan and source. Bob
rebuilds each subject, verifies the receipt digests, staging predecessor,
Verify reference, OpenApproval quorum and environment epochs, then checks
the serving `x-runway-version` without credentials. The check observes three
uncached health responses per successful verification and rereads the catalog
and flight. These observations do not replace independent deployment clearance.

## Rollout and recovery

1. Verify the real catalog, delegated grants, project mapping, release inputs
   and one independently promoted flight. Run a canary with one tracked item.
   Compare the exact PR head, merge SHA, receipt, artifact digest and version
   to Runway. Require one Kanbanger completion effect. Deny crossed tokens and
   stale grants. Test a rollback between the health observations.
2. If the observation fails, stop admitting work, remove the release configuration
   path and restart the sole worker after draining its lease. Reconcile pending
   issue effects, PRs and production receipts before resuming. Preserve the
   coordinator database. Do not reinstate automatic writes to the previous host.
3. A product rollback needs a separately cleared Runway recovery flight.
   Record the replacement receipt and verify health before reopening dependent work.

Contract references are [Atlas db35be4](https://git.forgegraf.com/gmackie/atlas/src/commit/db35be4108d0cdf231f42b735d60643e81233868/scripts/launch-evidence.mjs)
and [Flightdeck 7ec0854](https://git.forgegraf.com/gmackie/flightdeck/src/commit/7ec0854b6409b121dfec2f31ff098f1a0a15f9b4/apps/delivery/scripts/promote-runway.mjs).
