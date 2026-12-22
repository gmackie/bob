# Bob coordination contract

For reviewed KanBanger assignments in Bob, see [Agent SDLC](AGENT-SDLC.md).
It covers runtime selection, the T3 thread binding, the optional Cloudflare
Pi Durable executor and independent review of evidence.

For a T3 Code agent supervising durable plans over remote MCP, see
[Supervise the factory from T3 Code](REMOTE-MCP.md). MCP and REST use the same
authenticated coordinator and durable receipts; the dispatch worker remains the
execution owner.

The canonical wire model is [src/contract.forge](src/contract.forge). ForgeC
generates the OpenAPI 3.1 document, ForgeGraph contract IR and typed TypeScript
client in `generated/`. T3 can consume these without importing Bob's runtime.

This package defines the shared contract, local durable adapter, opt-in HTTP
host and opt-in dispatch worker. It enables no scheduler, provider process,
integration writes or deployments by default; Kanbanger writes happen only when an
operator runs `bob-coordinate-worker` with a Kanbanger configuration. Bob owns coordination; each bound runtime owns its
execution. Parent work: BOB-41 and T3CODE-6. Contract publication: BOB-42. Local durable admission: BOB-43. Execution recovery: BOB-44. Kanbanger adapter and dispatch worker: BOB-54.

## Verify and generate

Requires Node 24+, Git and Rust/Cargo 1.97+. The compiler source is pinned in
`compiler.json`; the generator builds that exact source in a temporary cache,
rather than modifying an installed ForgeC. It includes the FORG-1 nested-shape
fix. A local developer can supply `FORGEC=/absolute/path/to/forgec` of the pinned
version; output equality and schema fixtures must still pass.

```sh
npm ci
npm run verify
npm run generate   # only after intentional .forge changes
```

Commit generated artifacts. Verification rebuilds into a disposable directory
and compares each byte; a successful compiler exit alone is insufficient because
the compiler can warn and omit `contract.json`. CI builds the pinned compiler,
checks artifacts, runs wire and durable admission fixtures and checks the
generated client's types.

## Binding the contract

The ForgeC projection uses typed per-operation inputs instead of the initial
draft's generic `kind/payload` command envelope. Input fields still carry stable
`commandId` or `requestId`. Function bindings return HTTP 200 with an Operation;
its `accepted` state means asynchronous admission, never completed work. Queries
are typed POST functions in this slice. GetPlan/GetItem return current state and
a cursor captured atomically with the snapshot. ReadEvents resumes after that
cursor; consumers fetch changed resources and recover expired cursors by loading
a fresh snapshot. The runtime must implement this atomic snapshot boundary. The later runtime must bind these
semantics rather than claim the draft's 202/GET paths already exist.

Calls target the coordinator base URL for management, or the explicitly selected
T3 environment base URL for execution. All requests require server-derived actor
and workspace authorization. The generated client exposes wider Forge
administrative helpers; consumers must use only the coordination operations
listed in the contract, not infer administrative authority from client methods.

Command adapters must require Idempotency-Key to equal commandId/requestId;
receipt adapters deduplicate eventId. For commands,
store the fingerprint and receipt atomically, and replay before evaluating stale
expectedVersion. Generated optional headers do not implement this requirement.

Nested identities and bounded lists are validated by generated schemas. The local
adapter enforces configured project/environment policy and dependency DAGs. Later
execution adapters must bind trusted environment identity and enforce cancellation
races and production evidence provenance. The local execution adapter below checks
dirty-tree patch evidence, identity, state transitions and receipt sequence gaps.
Local fixtures do not establish a deployed environment's admission guarantees or
production delivery.

Use the scenario catalog in [adapter-scenarios.json](adapter-scenarios.json) as the
next runtime adapter acceptance surface. Scenarios are documented obligations,
not simulated passing runtime tests. Preserve CLIAPIProxy/Pistache configuration
as environment-local profiles; no credentials enter coordination payloads.

## Retry, recovery and evidence invariants

- Transport retries preserve IDs and payloads; deliberate work retry creates a
  new attempt after its predecessor is confirmed terminal.
- Unknown execution occupies capacity and cannot silently fail over.
- Plan edits pin version and scope; schedules fire a typed Bob trigger.
- Dependencies explicitly name execution, review, merge or production milestones.
- Execution and validation receipts never certify production.
- Validate the immutable source snapshot, approve checks for the exact current
  PR head, and require intended stage + artifact + deployment + health evidence.
- Deduplicate receipts after durable commit. Old-attempt facts remain history
  without advancing a newer attempt; reconnect resumes from a snapshot watermark.

## Local durable admission and CLI

The opt-in `runtime/coordinator.mjs` adapter uses Node 24's built-in SQLite and
ForgeC-generated D1 SQL from `storage/src/model.forge`. The PostgreSQL projection
is generated for review only; no PostgreSQL adapter or production migration is
enabled. Database version 7 is initialized once. Older versions upgrade transactionally
with the generated attempt (`0002_attempts.sql`), issue-effect
(`0003_issue_effects.sql`), command-log (`0004_command_log.sql`), input-delivery
(`0005_input_delivery.sql`), release (`0006_release.sql`) and assignment
(`0007_runs.sql`) migrations they lack. A failed upgrade rolls back
and leaves the prior version. Unsupported versions fail. Rollback steps:
`deploy/coordination/README.md`.
The local store and policy file are owned by the local operator. The optional
HTTP host derives actor/workspace authority from configured principals; requests
cannot supply that authority.

CreatePlan, UpdatePlan and ControlPlan commit plan/items, resource events, pending
notifications and a scoped command receipt together under `BEGIN IMMEDIATE`.
An operation's `succeeded` state certifies the management command persisted,
not issue execution or production completion. IDs are scoped by trusted workspace
and actor. Replays recheck current authorization, then return the original
operation before evaluating stale versions; changed command payloads conflict.
Commands retain receipts and events without pruning in this first slice.

The same adapter implements GetPlan, GetItem, GetOperation, ReadEvents and
GetCapabilities. Snapshot watermarks are read in the same transaction as state.
Cursors bind to the trusted workspace/actor; event pages are bounded. Pending
notifications survive restart. The base Coordinator exposes plan admission only;
the opt-in ExecutionCoordinator, CLI and HTTP host additionally support execution below.
Capabilities list only implemented operations and no execution/validation
profiles. Bob advertises durableExecutionAdmission=false: it coordinates work
but is not an environment admission server. Unsupported operations fail with CapabilityUnavailable.

Provide an operator-owned policy JSON file with `workspaceId`, `actorId`,
`targets` (exact ExecutionTarget objects) and `issueProjects` (integrationId,
workspaceId, teamId, projectId). Requests are the generated ForgeC input shapes:

```sh
npm run coordinate -- CreatePlan --database ./coordination.sqlite \
  --context ./policy.json --input ./create-plan.json
npm run coordinate -- GetPlan --database ./coordination.sqlite \
  --context ./policy.json --input ./plan-query.json
# --input - reads JSON from stdin. CLI defaults the key to commandId/requestId.
```

Programmatic callers must explicitly pass the commandId/requestId as idempotencyKey.
The CLI prints one response JSON to stdout or a structured error to stderr and
returns a nonzero exit code on failure. It also exports `bob-coordinate` as a
package bin for a prepared local installation.

Plans start in draft; start/pause/resume/cancel obey explicit state transitions.
Draft and paused edits require the current version. Once any attempt is
admitted, its plan definition is immutable; use a new plan for changed scope. Item IDs remain stable;
removing an admitted item is rejected until a tombstone protocol exists. A plan
can mark dependency-free items ready, but it never launches work. Plan cancellation is rejected while live attempts exist. Pausing stops
new dispatch without claiming to cancel an environment execution. Test traces
cover file-backed restart, canonical replay, rollback at two transaction phases,
separate-process concurrent version updates, isolation, authorization revocation,
DAG rejection, snapshots, pagination and CLI use.

The full adapter scenario catalog still includes unimplemented execution,
validation, release and production reconciliation. Its pending status remains
accurate; passing local plan tests does not satisfy those later scenarios.

## Execution requests, worker and receipts

`runtime/execution.mjs` provides ExecutionCoordinator, adding RequestExecution,
RetryItem and RecordExecutionReceipt to the nine plan operations. RequestExecution
uses the SubmitExecution input shape: callers provide stable request/attempt IDs,
a pinned plan version, issue snapshot, explicit target, scope, base revision and
an environment-local executionProfileId. Its Idempotency-Key equals requestId.
The transaction verifies readiness and plan capacity, reserves the item, persists
the immutable request and accepted operation, and appends resource notifications.
Capacity is execution capacity: a terminal attempt releases it, even if the issue
still needs validation, review or production delivery.

DispatchOnce claims a bounded lease, then performs network work outside the
transaction. Failed/lost/invalid responses mark execution unknown and keep the
reservation. After the lease expires, recovery calls FindExecution first; only
an explicit authenticated 404 permits replaying SubmitExecution with identical
IDs and payload. It never creates a replacement attempt or switches environments.
An expired competing worker cannot apply stale admission. Local persisted leases
also survive a process crash during dispatch.

The HTTP port requires an exact configured ExecutionTarget and positive
capabilities: durableExecutionAdmission=true, SubmitExecution, FindExecution and
the chosen executionProfileId. The remote endpoint must atomically deduplicate
admission and honor lookup consistency. This worker cannot prove that guarantee
for a server; capability declaration and environment conformance are prerequisites.
The existing T3 thread.create/turn.start route does not qualify and is not used.
A native T3 admission endpoint remains work under T3CODE-6. No deployed server
is enabled or claimed compatible by this slice.

```sh
npm run coordinate -- RequestExecution --database ./coordination.sqlite \
  --context ./policy.json --input ./execution-request.json
npm run coordinate -- DispatchOnce --database ./coordination.sqlite \
  --context ./policy.json --bindings ./environment-bindings.json
```

Bindings are an operator-owned array of `{ target, baseUrl, authToken? }`, with
credentials held outside command payloads/database. Requests have a timeout and
refuse redirects. DispatchOnce runs once, without a recurring scheduler, and
prints a structured result (including unknown state when admission is uncertain).

RecordExecutionReceipt requires a trusted `receiptEnvironmentId` in host context
matching the receipt environment. The HTTP host derives this field from the
operator-owned authenticated principal context, never from the request.
Admission execution/thread/repository identity, dirty-tree patch evidence and
receipt sequence are checked before recording a terminal fact. The receipt stream
is per attempt, beginning at 1; this slice has a single terminal receipt and
rejects gaps rather than inventing omitted facts. Exact event replay is stable;
conflicting terminal facts fail. All fact/state/operation/event/receipt updates
commit together. A failed/cancelled current attempt can be retried explicitly
with the current item version and predecessor ID; the transaction creates fresh
request/attempt IDs and preserves the old terminal fact.

Success records execution-succeeded and releases dependencies requiring that
milestone. An execution-target item completes; review/merge/production items
move to validating and get a release (below). Pause/resume retains attempt
outcomes and recomputes ready dependencies in the plan transaction. Execution
cancellation remains unimplemented; no execution receipt closes a production issue.

## Releases (BOB-82)

A succeeded receipt for a review-ready, merged or production item opens a row in
`coordination_release` (storage version 6) in the receipt transaction and
projects it as `ItemSnapshot.release`. The worker, started with `--release`,
carries it forward one step per pass (`runtime/release.mjs`, Forgejo and
ForgeGraph through `runtime/forge-port.mjs`):

| Stage | Item state | Moves on when |
| --- | --- | --- |
| `awaiting-publish` | validating | the branch head is known: the receipt's `publishedHead` (T3 pushed it), else the branch on Forgejo. The PR from the receipt is used, else an open PR for the branch, else one is opened. 15 min without a branch, or a `publishSkippedReason`, blocks. |
| `checks-running` | validating | Forgejo's combined status for the exact head is `success` with at least one status (→ `review-ready`, milestone `review-ready`), or `failure`/`error` (→ `checks-failed`, item `failed`; RetryItem starts a new attempt). 30 min with no status blocks. |
| `review-ready` | review | the plan's `autoMerge` (else the policy's `release.autoMergeDefault`) is on, or a RequestRelease `merge` names the current head: approve at the head (a refused self-approval is noted, not fatal), then merge with `head_commit_id` (milestone `merged`). A moved head goes back to `checks-running`. A PR merged by hand is followed. |
| `merged` | completed (target merged) or deploying | the repository's `.forgegraph.yaml` names an app; without one the release blocks. |
| `deploying` | deploying | a ForgeGraph production deployment that is `active` contains the merge commit (equal, or among the head's 200 newest ancestors) has a nonempty artifact reference, remains active across the health read, and app health is `healthy` (→ `production-verified`, item completed, milestone `production-verified`). A failed deployment, or none after 3 h, blocks. |

autoMerge only merges the head the environment published (or the first head
found on the branch); a head pushed by anyone else needs an explicit
RequestRelease merge naming it. A retry ignores heads earlier attempts
published. Only the deployment live in production now counts as evidence; one
replaced by a rollback never does.

Safety assumption: "green" is Forgejo's combined status, which is only as
complete as the statuses posted so far. Repositories run with autoMerge should
make their CI checks required in branch protection, so a fast early status
cannot stand in for the full run. Review and merge milestones stay true when a head later moves. An explicit
rollback revokes the production milestone and returns unadmitted dependents
from ready to pending. Previously admitted execution is not interrupted.

`blocked` keeps the item's state with a `note`. `RequestRelease open-pr`
retries publishing, or resumes a blocked release at the stage it blocked in; `RequestDeployment rollback` (tier 3 on the edge) rolls the
recorded deployment back through ForgeGraph and blocks the release. Commands
stay `accepted` until the worker carries them out. A superseded or cancelled
attempt's release is retired.

Retries (BOB-88): RetryItem gives the new attempt its own branch, the item's
first attempt's branch plus `-a<N>` (N is the attempt's 1-based number for the
item: `-a2`, `-a3`, ...; the base is truncated, never the suffix, to stay within
240 characters), so the environment never reuses a branch an earlier attempt
created. The superseded attempt's release becomes due at once; the driver
retires it and, on the next pass, re-reads the PR it recorded: an open,
unmerged PR is closed, then gets a comment (`Superseded by attempt <id>
(retry). Closed by Bob coordination.`); a merged or already closed PR is left
alone. The comment is best-effort: Forgejo needs `write:issue` for PR comments,
and a release token scoped only to `write:repository` gets HTTP 403, so the
close goes ahead and `comment: "skipped (HTTP 403)"` is recorded. The outcome is
recorded on the release (`supersededPullRequest`) so it happens once; a failed
close keeps the release retired and retries with back-off.
Cancellation alone never closes a PR. PR titles carry the issue key once: a
work title that already starts with it is used as is.

Bob comments on release facts. `review-ready` can move an open issue to the
team's active "In Review" state. A current rollback reopens completed work
in the team's active "In Progress" state and leaves canceled issues alone.
`production-verified` completes Bob's delivery work and posts a comment.
Kanbanger checks signed delivery evidence and the remaining Path to done
requirements before closing the issue.

## Authenticated HTTP host

Install the packed package with Node 24 and start `bob-coordinate-server`:

```sh
bob-coordinate-server --database ./coordination.sqlite --principals ./principals.json
```

The default listener is `127.0.0.1:4780`. Set `--host` and `--port` explicitly
when exposing it through your environment proxy. The principals file is a private,
operator-owned array; each entry has a unique `token` of at least 32 characters,
a `context` with the same target/issue policy used by the CLI, and an explicit
`operations` allowlist. Use separate viewer and environment-receipt credentials.
Only an environment-receipt principal should have `receiptEnvironmentId` and
`RecordExecutionReceipt` authority. Keep tokens out of command payloads.

Send `Authorization: Bearer <token>` and `Content-Type: application/json`.
Mutation `Idempotency-Key` headers must match their command/request identifiers.
Routes and bodies come from the generated ForgeC OpenAPI document. `ListPlans`
returns owner-scoped summaries in pages of at most 50. Bodies are bounded to
1 MiB; unsupported operations fail explicitly. This host does not start a worker:
run `bob-coordinate-worker` (below) or the explicit `DispatchOnce` CLI with
operator-owned environment bindings to admit queued execution in T3. Pass
`--kanbanger ./kanbanger.json` to resolve issues on admission (below).

## Kanbanger adapter

`runtime/kanbanger.mjs` is a self-contained GraphQL client over `fetch` for
Kanbanger's Linear-compatible API (it does not import Bob's API package). It sends
the API key as `Authorization: <key>`, as Bob's `LinearClient` integration does,
uses a timeout, refuses redirects, requires https (http only for loopback) and
reports structured errors (`IssueNotFound`, `KanbangerUnauthorized`,
`KanbangerUnavailable` (retryable), `KanbangerRejected`,
`KanbangerReadBackMismatch`). Error messages never contain the key.

- `resolveIssue(identifierOrUuid)` returns `{ id, identifier, title, url, state,
  team: { id, key, name }, project: { id, name } }`. Reads accept `BOB-37`.
- `workflowStates(teamId)` discovers the team's states once per client and caches
  them. State IDs are never hard-coded.
- `updateIssueState(uuid, stateId)` and `createComment(uuid, body)` require the
  issue UUID (the deployed API needs UUIDs for mutations). Comment text and all
  inputs travel as GraphQL variables. A state update is read back and verified.

Operator-owned `kanbanger.json` (keep it private; prefer `tokenEnv`):

```json
{
  "endpoint": "https://tasks.gmac.io/graphql",
  "tokenEnv": "KANBANGER_API_KEY",
  "integrationId": "kanbanger",
  "inProgressStateName": "In Progress",
  "timeoutMs": 10000
}
```

`endpoint` defaults to `https://tasks.gmac.io/graphql`; `token` may replace
`tokenEnv`. `integrationId` names which IssueRef integration this client serves.

### Independent acceptance

Roll out Kanbanger's completion policy, rule queries and evidence checks before
enabling the updated planner, dispatch worker or verifier. Keep the verifier
outside the implementation runner and release worker. Use a separate, authorized
Kanbanger member's read/write credential for the intended workspace. The
verifier client checks the workspace, project, team and account against the
private configuration and exposes only the single-criterion operation.

```json
{
  "integrationId": "kanbanger",
  "tokenEnv": "KANBANGER_VERIFIER_TOKEN",
  "verifier": {
    "workspaceId": "<workspace UUID>",
    "projectId": "<project UUID>",
    "teamId": "<team UUID>",
    "actorId": "<verifier UUID>"
  }
}
```

Before measuring, read the current requirement and pin its rule ID,
`verificationKey` and candidate revision. Keep the response private.

```sh
kanbanger api 'query($id:String!){issue(id:$id){id completionPolicy} issueCompletionRules(id:$id)}' --variable id="$ISSUE_ID"
```

Independently verify the outcome against that candidate. For `device`, record
the hardware, OS and result. For `journey`, include the live steps and observed
outcome. For `observation`, wait for the full interval and record its bounds,
threshold and measured value. Use `other` for another reproducible check.
Submit one passing result per requirement with a durable, access-controlled
HTTPS link. Keep credentials and signed URLs out of evidence. An incomplete or
failed check stays open.

```json
{
  "issueId": "<issue UUID>",
  "ruleId": "<rule UUID>",
  "verificationKey": "<key recorded before measurement>",
  "result": "passed",
  "reason": "Revision abc123 served 1,800 requests from 12:00 to 12:30 UTC on 2026-12-21 with no errors. Limit was 0.1%.",
  "evidenceKind": "observation",
  "evidenceUrl": "https://reports.example.org/checks/42"
}
```

```sh
node runtime/verify-acceptance.mjs /private/verifier.json < /private/observation.json
```

The command returns the confirmed issue ID, rule ID and satisfaction time.
Retry an interrupted request with the identical input. If the key changed,
repeat verification against the new revision. Never attach an old report to
a new key. To roll back, pause the affected Bob workers, retain the Kanbanger
gates and leave queued effects intact. Keep earlier workers that write Done on
delivery disabled.

### Issue resolution on admission

`ExecutionCoordinator` accepts an optional `issueResolver`. Without one, admission
is unchanged. With one (`kanbangerIssueResolver(client)`, enabled by
`--kanbanger` on `bob-coordinate` and `bob-coordinate-server`), CreatePlan,
UpdatePlan, RequestExecution and RetryItem must enter through the async
`admit()` method. It resolves every admitted IssueRef in Kanbanger before opening
the SQLite transaction; the resolved issue must match the IssueRef identity and
its team (UUID or key) and project UUID must equal both the IssueRef and a
configured policy `issueProjects` entry. Otherwise admission fails with
`IssueNotFound`, `IssueMismatch`, `IssueProjectMismatch`, `IssueUnresolvable`
or `IssueResolutionUnavailable` and nothing is written. The transaction rechecks
that the issue it admits is the one resolved; a synchronous `call()` with a
resolver configured fails with `IssueUnverified`. Idempotent replays return the
stored operation without contacting Kanbanger. The wire contract is unchanged.

## Lifecycle outbox

`coordination_issue_effect` (ForgeC model `CoordinationIssueEffect`) holds
Kanbanger lifecycle effects keyed by `(attemptId, fact)`. Rows are inserted in the
same transaction that admits an attempt (RequestExecution/RetryItem) or records a
terminal execution receipt, so a rolled-back transaction leaves no row and a
replayed command or receipt adds none.

| Fact | Kanbanger write |
| --- | --- |
| `admitted` | Set the team's "In Progress" state (by name, else the first `started` state). An issue already started, in review, done or cancelled is left unchanged. |
| `execution-succeeded` | Comment with request/attempt IDs, environment, execution, thread, checkpoint commit and tree digest. The state is never set to Done. |
| `execution-failed`, `execution-cancelled` | Comment with the same receipt summary. No state change. |
| release facts (BOB-82) | Comment. Review-ready can move to In Review and a current rollback can reopen work. Production verification leaves issue closure to Kanbanger. |

`drainIssueEffects()` claims one row at a time under a lease, writes outside any
transaction, reads the result back and only then marks the row `delivered`.
Comments embed a `bob-coordination-effect: <attemptId>:<fact>` marker; before
commenting, the drain reads the issue's comments and treats a present marker as
delivered, so a crash between the write and the settle does not comment twice.
Retryable failures record `delivery_attempts`, `last_error` and a jittered
exponential `next_attempt_at` (5 s doubling to 15 min); issue-specific failures
(not found, moved project, missing state) become `rejected`; issues of another
integration become `skipped`. Pending rows and leases survive restart.

## Dispatch worker

```sh
bob-coordinate-worker --database ./coordination.sqlite --context ./policy.json \
  --bindings ./environment-bindings.json --kanbanger ./kanbanger.json [--interval-ms 5000]
```

Each loop runs the existing `DispatchOnce` path unchanged (bounded lease,
FindExecution before any replay, unknown state on ambiguity), then drains up to
10 outbox rows. Idle loops wait about `--interval-ms` with jitter; failures back
off exponentially with jitter up to 60 s. Each step prints one JSON line
(`start`, `dispatch`, `drain`, `stop`) to stdout; tokens never appear in logs.
SIGTERM/SIGINT stop the loop after the current step settles its lease, then the
database closes. The worker records no receipts. Without `--release` it does not
validate, merge, deploy or close issues; with it, it runs the release driver
after the drain (see "Releases").

Config files, all operator-owned:

- `policy.json`: `{ workspaceId, actorId, targets: ExecutionTarget[], issueProjects: [{ integrationId, workspaceId, teamId, projectId }] }`.
  With Kanbanger, `teamId` is the team UUID or key and `projectId` the project UUID.
- `environment-bindings.json`: `[{ target: ExecutionTarget, baseUrl, authToken? }]`.
- `kanbanger.json`: shown above.
- `release.json` (optional, BOB-82): `{ forgejo: { instanceUrl, token, reviewToken? }, forgegraph?: { baseUrl, token }, repositories?: { "<repositoryId>": "owner/repo" } }`.
  https only. The Forgejo token needs repository read/write on the target repositories (branches, PRs, merge); `reviewToken`, if set, approves as a different user. The ForgeGraph token reads deployments and health and can roll back. `policy.json` may carry `release: { autoMergeDefault, repositories }`.

### Flightdeck lifecycle export (BOB-62)

The autonomous worker can export durable `admitted` and `execution-*` facts to
Flightdeck's authenticated server ingestion API (FLIG-8). Pass
`--flightdeck /etc/bob/flightdeck.json` with operator-owned configuration:

```json
{
  "endpoint": "https://<flightdeck-host>/v1/server/events",
  "tokenEnv": "BOB_FLIGHTDECK_TOKEN",
  "checkpoint": "/home/bob/.bob/flightdeck/checkpoint.sqlite"
}
```

Provide the token through the service's secret environment file. Keep the
checkpoint directory writable by the service user and separate from the domain
SQLite database. The checkpoint is scoped to workspace, policy owner and endpoint.
Use a new checkpoint when restoring/replacing the domain database.

Export reads committed facts without modifying their Kanbanger delivery state.
It sends at most 50 events per loop, uses a two-second HTTP timeout and backs off
analytics failures up to one minute independently of execution backoff. A restart
retries unacknowledged facts with the same SHA-256 event ID. Pipelines accepts
at least once; analytics consumers must deduplicate by `(app_id, event_id)`.
Keep lifecycle rows until their analytics checkpoint has passed them; do not
prune/reuse rowids underneath an exporter.

Payloads contain an explicit allowlist of plan, item, request, attempt, environment,
execution/profile IDs, lifecycle fact and current-attempt flag. Work instructions,
credentials, exception messages and evidence URLs never enter these events.
Existing execution traces remain unchanged. This initial slice covers durable
admission and terminal receipts; it does not claim dispatch latency, trace export,
Kanbanger delivery counts, or full runner-health coverage.

Analytics configuration errors are logged as `configuration-unavailable` and do
not stop the worker; fix configuration and restart to enable export. Failed HTTP
or partial acceptance leaves the checkpoint unchanged. `flightdeck: unavailable`
logs identify an export outage without leaking the response or credential.

Roll out Flightdeck's FLIG-8 migration and endpoint first, register `app_bob`,
install an expiring app-scoped key, then enable the worker option. Verify a scratch
plan's admission and receipt event IDs and counts in Flightdeck, plus worker
health and unchanged issue lifecycle. Retain the existing worker configuration
for rollback; removing `--flightdeck` disables analytics without altering work.

## BOB-41 acceptance boundary

Production verification requires an active deployment containing the merge,
a nonempty store path or version ID, and healthy production health. A second
deployment read checks that deployment identity, revision and artifact did not
change during the health read. The durable issue effect retains the deployed
revision, artifact, health and verification time alongside attempt/PR/deployment
links. This is an observation across APIs, not an atomic ForgeGraph health receipt.
A queued closure is skipped if its attempt or verified deployment is no longer
current. Explicit rollback removes production readiness and queues reopening.
Issue effects serialize by integration/workspace/issue identity while a delivery
lease is live. A closure invalidated during delivery queues durable compensation,
including when its lease was reclaimed. Delivered rollback effects recheck the
external issue every minute until a newer attempt or completed delivery supersedes
them. This repairs late writes after a worker crash or lease expiry; comments keep
their idempotency marker. Reopening failures retry with backoff. This is eventual
reconciliation: the remote API does not offer an atomic fence against local state.

This increment does not establish full BOB-41 acceptance. External rollback and
post-verification health monitoring,
repeat verification effects after rollback/repair, cross-host attempt handoff,
TriggerPlan scheduling, and ForgeC runtime adapter
parity remain outstanding. Generated schemas and SQL are not proof that runtime
ownership migrated through ForgeC. Production rollout and a two-environment
CLIAPIProxy/Pistache recovery pilot must record exact revisions, artifacts,
deployments and health before closure. Keep existing UI/dispatch paths and OODA
jobs until replacement acceptance is recorded.
