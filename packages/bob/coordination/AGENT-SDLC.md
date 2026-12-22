# Agent SDLC in Bob

Bob owns dispatch and the attempt ledger. KanBanger owns the issue and its intent document. A T3 Code environment runs an existing thread workflow. The optional Cloudflare Worker runs Pi Durable against one disposable Sandbox through AI Gateway. Both use the same Bob item, command confirmation, reconciliation and evidence views.

The mapping follows `gmackie/agent-sdlc` revision `09c06a6d23b9e87fb5eb5a0744c1a48a08786c24`, buildout chapters 01, 03 and 04. Those chapters propose shapes. Bob keeps the wire contract in [ForgeC](src/contract.forge) and constructs the private `ExecutionIntentManifest` in [agent-sdlc.mjs](runtime/agent-sdlc.mjs). Bob uses the workspace as the tenant boundary.

## Planning documents in Bob

Open **Planning → Ideas, SHIPs & PRDs** on web, phone or tablet. A connected project also opens its own filtered library. The workspace needs an enabled Linear-compatible integration pointing at a KanBanger HTTPS GraphQL endpoint, a key with the appropriate read and write scopes, and references enabled in KanBanger. Sync projects and issues to make them available for linking. The integration contract was checked against KanBanger revision `62b29c1f458ea2f5325cdaba205cd6c9bd1823ee`.

Bob uses the workspace integration account for changes and discussion. It exposes shared workspace documents and shared documents in connected projects. Personal and restricted documents are excluded. Bob viewers have read-only access. Use an integration account whose workspace and project access is appropriate for everyone in the Bob workspace.

1. Capture an Idea with notes. The first line supplies a title if you leave it blank.
2. Use **Draft SHIP** to describe a customer outcome or **Draft PRD** to specify requirements. Each creates a separate draft referencing the source revision. You can also start directly with either type.
3. Use **Edit details** to choose an editorial owner and stage. **Edit content** creates a revision. **Discussion** anchors comments to that revision. Restoring an older version adds a new revision.
4. Use **Links** to reference another document or an imported issue. To prepare a managed run, create an Intent in the issue’s project, fill in the JSON instructions and acceptance criteria, then use its document ID, current revision and SHA-256 digest in the reviewed grant below. Saving, linking and changing a stage never approve or dispatch an agent.

### From plan to Path to done

Give each `bob-plan` task a separate, measurable outcome per entry in
`acceptanceCriteria` (up to 20 entries of 1–200 characters). For example,

```bob-plan
{"tasks":[{"title":"Save a station filter","acceptanceCriteria":["An iOS user sees the same filter after relaunch.","An Android user sees the same filter after relaunch."]}]}
```

Bob saves one outcome per draft line and sends the list in the Kanbanger issue
creation request. Missing criteria leave an acceptance review outstanding.
The planning API can declare implementation, production, publication or
operational work. Only an authorized Kanbanger operator can deliberately opt
into delivery-only work. Check the issue's Path to done against the approved
intent before dispatch. An intent document alone never satisfies a rule.

## Authority and limits

- The current decision source is a reviewed, operator-owned grant in the worker context. Its approval references are audit identifiers. There is no live OpenApproval lookup. The authenticated Bob actor is recorded. Only enable the command channel for a principal whose users may dispatch the reviewed work.
- With `agentSdlc` present, the whole principal is managed. An empty list denies new runs. The edge accepts an issue UUID, runtime and numeric issue version. The worker resolves the approved assignment, including the full target. The ordinary RequestExecution API cannot bypass the grant. Principal configurations without this property retain existing T3 behavior. Use distinct principals and bindings for managed and legacy work.
- Use the same context for the worker and coordinator. Keep its database and credentials private. The worker re-reads the policy before managed submission. A changed grant holds the attempt. Update files atomically and restart the worker to refresh mirrored choices, targets or bindings. Keep old bindings available until outstanding attempts settle. Revocation blocks new submissions. Cancel active work separately.
- Runtime selection is explicit. Recovery looks up the same request in its original environment. A retry has a new attempt and branch with the same manifest. A plan pause stops new dispatch. It does not interrupt an admitted model call. T3 uses its existing cancellation and terminal receipt behavior. Cloudflare records a cancellation request and Bob waits for terminal confirmation.
- Managed completion is scoped to execution. The worker posts a KanBanger receipt and leaves acceptance, review, merge and deployment separate. Bob disables manual Done for managed issues. The sandbox check is preview evidence. Independent Verify and approval services still need to qualify a candidate. The legacy release driver remains separate.

## Skills for managed turns

[Bob Intent Turn](../../../.agents/skills/bob-intent-turn/SKILL.md) guides implementation against the reviewed criteria. [Bob Delivery Monitor](../../../.agents/skills/bob-monitor-delivery/SKILL.md) follows one published candidate. Both live in the repository's agent skill directory. For another execution repository, provision both trusted directories together in the agent's skill search path to enable the full references.

New managed work includes a JSON line with the approved document ID, revision and criterion IDs in acceptance text order. It also includes portable guidance for environments without the skills. Bob binds this guidance in the work digest and checks it again at submission. Unversioned and version 1 queued requests retain their original digest. If the 16,000-character instruction limit leaves too little room, Bob shortens the guide first and ultimately preserves the approved instructions alone. The coordinator manifest retains the IDs. Legacy dispatch reads the current issue's acceptance rule IDs and titles and leaves verification keys and evidence out of the runner prompt.

Finish implementation with `markIssueDone: false`. Hand the candidate revision,
observations and outstanding checks to an [independent verifier](README.md#independent-acceptance).
Kanbanger reconciles completion after each applicable requirement has evidence.

For every criterion record the observed result, source identity, relevant test or visual artifact and any unresolved checks. Use temporary probes for one-off validation. Keep regression tests in normal discovery. For UI changes inspect actual screenshots and review video of interaction or motion. A file-only Pi turn leaves execution and visual proof to a capable host. These are instructions for agents. They do not add acceptance authority or turn an execution receipt into a review decision.

After publication a viewer can follow the live evidence without an interactive terminal

```sh
bob-tui watch "$ITEM_ID" "$ATTEMPT_ID" "$PUBLISHED_SHA" --seconds 35
```

This reuses the Bob TUI credential for the configured HTTPS origin. It prints changed JSON snapshots for the pinned candidate. Exit 0 means observations arrived, even for failed builds. Exit 1 indicates a command or access problem, 2 means no data and 3 means the pin is stale or missing. Use the matching receipt to assess the actual outcome. An execution that publishes after the turn exits needs a subsequent monitoring pass.

## Configure a reviewed issue

Use a project-scoped KanBanger document of kind `intent`. Its revision text must be JSON shaped like this example.

```json
{"instructions":"Hide empty stations.","criteria":[{"id":"floor","text":"A station with no agents is hidden."}]}
```

Pin the exact text's SHA-256 including whitespace. Use the issue's GraphQL `updatedAt` as Unix milliseconds, the workspace ID used by the documents API and the Git default branch's exact head. Copy the selected routes' targets into the principal's existing `targets` allowlist. Match team and project to a KanBanger `issueProjects` entry. The sample values below are placeholders.

```json
{
  "agentSdlc": [{
    "issueId": "00000000-0000-4000-8000-000000000001",
    "teamId": "BOB",
    "projectId": "project-id",
    "expectedVersion": "1796000000000",
    "documentId": "intent-id",
    "revision": "revision-id",
    "digest": "sha256:<64 lowercase hex characters>",
    "approvalRefs": ["approved-decision-id"],
    "baseRevision": "<40 lowercase hex characters>",
    "expiresAt": "<ISO 8601 expiry>",
    "nonGoals": ["Release to production"],
    "routes": [
      {
        "runtime": "t3",
        "executionProfileId": "t3-bob",
        "profileRevision": "v1",
        "target": {"environmentId":"t3-bob","projectId":"bob","repository":{"integrationId":"forgegraph","repositoryId":"example/bob"}}
      },
      {
        "runtime": "cloudflare",
        "executionProfileId": "pi-bob",
        "profileRevision": "v1",
        "target": {"environmentId":"cloudflare-bob","projectId":"bob","repository":{"integrationId":"forgegraph","repositoryId":"example/bob"}}
      }
    ]
  }]
}
```

Use one route to offer a single runtime. Each route needs a unique full target. For each, add a private binding with the exact same target and its own service credential. For example, the Cloudflare entry in `bindings.json` is as follows.

```json
{
  "runtime": "cloudflare",
  "workspaceId": "example",
  "profiles": {"pi-bob": "v1"},
  "target": {"environmentId":"cloudflare-bob","projectId":"bob","repository":{"integrationId":"forgegraph","repositoryId":"example/bob"}},
  "baseUrl": "https://executor.example.com",
  "authToken": "<worker bearer secret>"
}
```

For T3, use the paired environment endpoint, matching `t3` runtime, profile map and workspace ID. T3 still receives the existing SubmitExecution payload. The operator must configure that T3 profile to restrict tools and publishing rights. Bob validates the binding's profile revision and advertised profile ID. The T3 protocol does not attest the profile contents.

Run the existing [worker](README.md) with `--kanbanger`, `--edge`, `--release`, `--bindings` and the usual database/context options. Enable `issues: {}` and the `DispatchIssue` command in the edge configuration. Enable the existing tail for T3. The release configuration supplies read access to the source baseline. Supply `--budget` for the existing capacity governor. The KanBanger token needs GraphQL issue read, document revision read under the same origin, and comment write to deliver receipts. The managed flow leaves the issue unchanged at reservation so it can recheck the exact issue version.

## Cloudflare executor

1. From this package run `npm ci`, then `npm --prefix cloudflare ci`. The Worker is a separate deployment unit. The Bob website does not need the Pi or Sandbox dependencies.
2. Configure [wrangler.jsonc](cloudflare/wrangler.jsonc) for one workspace, repository and execution profile. Provide a private HTTPS route reachable by the coordinator. Configure an isolated R2 evidence bucket and retention policy. The project must support Containers. Bump the profile revision for changes to toolchain, model or verification policy.
3. Use Worker secrets for `BOB_TOKEN` (at least 32 characters), `GATEWAY_TOKEN`, optional provider credential `PROVIDER_KEY` and optional read-only Forgejo `FORGE_TOKEN`. The Gateway needs a compatible chat model and provider authentication. Set gateway spending and rate limits. The Worker constrains a run to 12 tool rounds and at most 15 minutes. Token counts come from Pi. Bob does not infer dollar costs.
4. The Worker streams the source archive for the pinned commit into a container with internet access disabled. The image needs Git, Python with tarfile data filters and all dependencies for the configured offline `VERIFY` command. The example `node --test` is illustrative. Build a project-specific image with a meaningful check before enabling work. The model can list, read and write bounded UTF-8 files. It has no shell tool. Verification runs repository code inside this isolated environment.
5. Run `npm --prefix cloudflare test`, `npm --prefix cloudflare run check` and, with Docker, `npm --prefix cloudflare run check:image`. The Worker check starts local workerd with a simulated Gateway and container. The image check builds the actual Dockerfile in a Wrangler dry run. These commands do not deploy.
6. In staging, choose a reviewed issue from Bob's Arcade. Check the runtime, intent, profile, checkpoint and evidence in the item detail and via `bob_get_item`. Look for a single attempt after reloading. Verify cancellation, a stale grant, failed verification and recovery from an interrupted response before widening access.

Cloudflare status uses authenticated outbound polling from the existing coordinator. The edge distributes changes over Bob's WebSocket. A successful run has a nonempty Git patch and a successful check. A patch references its input commit and a tree digest. The digest is SHA-256 of the UTF-8 string `git-tree:<git write-tree result>`. The R2 object keys are `patch:<sha256>` and `verification:<sha256>`. Read objects using an authorized bucket client, verify their hashes and apply the patch against the pinned commit in a disposable checkout. A missing source checkpoint never becomes a synthetic commit. Treat evidence and Pi transcripts as private source data.

## Monitor T3, Runway and Verify in Bob

Open the SDLC item in Bob or its Attention screen on mobile. A T3 attempt shows its environment, project, thread, optional turn and the relay tail. The coordinator exporter projects up to eight earlier T3 admissions per item, including available checkpoint and published commits. Existing items acquire the fields on the next snapshot or item update. A published execution receipt can identify a candidate without opening a release. Once a release exists, its current head takes precedence. Bob never uses a sandbox input or an unpublished checkpoint for Runway or Verify. This display does not change any gate, merge or approval.

### Worker settings

Keep the existing workspace binding and viewer allow-list. Configure the following on Bob's Worker. Set secrets with the deployment secret manager. Use grants limited to the workspace and repositories that **all** authorized SDLC viewers may see.

| Setting | Value |
| --- | --- |
| `SDLC_PIPELINES` | JSON keyed by exact ForgeGraph owner/repo, e.g. `{"org/bob":{"runway":"source-bob","verify":"verify-bob","scope":"unit"}}`. Replace the IDs with the Runway candidate repository and enrolled Verify repository and scope. Either integration can be omitted. |
| `SDLC_RUNWAY_ORIGIN`, `SDLC_RUNWAY_WORKSPACE` | HTTPS delivery API origin and workspace ID |
| `SDLC_RUNWAY_TOKEN`, `SDLC_RUNWAY_GATEKEEPER_TOKEN` | Separate secrets for the Nathan application grant and Gatekeeper PDP grant permitted to list workspace flights. Rotate before expiry. |
| `SDLC_VERIFY_ORIGIN`, `SDLC_VERIFY_TOKEN` | HTTPS Verify customer API origin and a secret with read access to report history |
| `SDLC_VERIFY_STREAM_KEYS` | Secret JSON object keyed by ForgeGraph owner/repo. Give each repository a unique random bearer of at least 32 characters. Never reuse the coordinator ingest token or any provider credential. |

Origins have no path, query or credentials. Bob polls while watched, normally every 30 seconds, and filters by repository and exact published SHA. It displays up to eight matching flights with up to 24 current legs each and up to twelve matching receipts from the latest 50 reports in the configured scope. An unavailable provider is shown separately from an empty result. Runs on the same repository and SHA share the same evidence, including reruns. A matching SHA alone does not identify which T3 turn started a build.

### Optional Verify progress stream

The Verify API stores normalized receipts and rejects raw logs. In a trusted CI job, wrap the existing pinned Verify collector. Set `BOB_VERIFY_STREAM_URL` to `https://bob.example/api/sdlc/verify-output` with your Bob host and inject that repository's secret as `BOB_VERIFY_STREAM_TOKEN`. Keep Verify's own upload credentials separate. Use a unique run ID for every attempt and matrix job. For GitHub OIDC retain the `github:<run_id>:<attempt>:` prefix. Supply the full, lowercase, 40-character SHA of the tested checkout.

```sh
node packages/bob/coordination/runtime/verify-stream.mjs \
  "$VERIFY_DIR/scripts/verify-ci.mjs" run --config .verify/config.json \
  --revision "$TESTED_SHA" --run-id "$VERIFY_RUN_ID" --report .verify/results.xml \
  -- pnpm exec vitest run --reporter=default --reporter=junit --outputFile.junit=.verify/results.xml
```

The wrapper removes Bob credentials before starting Verify. It passes through local output, mirrors selected progress lines about once per second, and sends a heartbeat during quiet periods. Only enable this for trusted tests with non-sensitive names and output. Pattern filters cannot guarantee removal of every secret. The stream is ephemeral and may disappear on edge hibernation. Bob shows the latest three streams per candidate, each limited to 40 lines of 240 characters. Frames over 48 KiB are refused. A stream goes quiet after one minute without updates and expires after five minutes. The collector's exit status is preserved if streaming fails. A finished stream means the collector exited. Look at the separate Verify receipt for the outcome.

To check the integration, watch an enrolled item, run a known test job, match the flight head and receipt run ID against the job, then retry on a different revision. The previous thread should remain visible while the old stream disappears. To disconnect a repository, remove its mapping and stream key and restore the unwrapped Verify command.

