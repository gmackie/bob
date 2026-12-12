---
name: bob-monitor-delivery
description: Use when a Bob turn needs to follow a published candidate through Runway flights, individual builds and live Verify test output, or reconcile final receipts after retries.
---

# Monitor one Bob candidate

Use read-only access. Monitoring grants no authority to start, retry, approve, cancel, deploy, publish, upload or accept a baseline. Never treat sample data, simulated connectors, a plan preview or a previous green revision as evidence.

## Pin the work

Resolve the Bob workspace, repository, item ID, current attempt, intent revision and **published** candidate SHA. Record the T3 thread/turn or Pi execution when available. Use the current release head or the active execution's published receipt. A checkpoint, default branch, sandbox input or local working copy cannot establish a published build. If the candidate will only be published after this turn exits, report the local evidence and hand off monitoring. A new attempt or head invalidates the watch. Resolve a new pin before continuing.

## Observe Bob

Open the SDLC item's attempt view or use the authenticated Bob TUI. With the current CLI installed and an existing viewer session, run

```sh
bob-tui watch "$ITEM_ID" "$ATTEMPT_ID" "$PUBLISHED_SHA" --seconds 35
```

From a trusted Bob checkout with workspace dependencies installed, substitute `pnpm --dir apps/bob-tui exec tsx src/cli.tsx` for `bob-tui`. Use the approved HTTPS origin via `BOB_URL` or `--url`. The command reuses that origin's stored device key. Keep secrets out of arguments, logs and artifacts.

Read each JSON line as a replacement snapshot. The stream contains flight IDs, legs, current attempts, operation IDs, matching receipt IDs and artifact digests when returned, Verify progress and report summaries. The CLI emits only changed snapshots. Exit 0 means data arrived, including failures. Exit 1 indicates access or invocation failure, 2 means no observations and 3 means the pin is missing or stale. Bob refreshes providers about every 30 seconds. An absent field can mean no connection or a pending read, null indicates unavailability, and an empty list means no match in the recent window. Use the provider reads below when needed.

## Reconcile with the providers

1. **Runway flight.** With a live authorized integration use `runway_flights` for the workspace. Match `inputs.candidate.repositoryId` and `headRevision` exactly. Select the expected plan revision and flight ID. If several reruns share a SHA, distinguish them by recorded run ID or operation linkage. Report ambiguous matches separately. Read `runway_flight` with workspaceId and runId. Resume `runway_events` using the last processed sequence as `after`. Refresh the full flight after a gap or reconnect. The equivalent read routes are under `/api/v1/workspaces/{workspaceId}/flights`, then `/{runId}` and `/{runId}/events?after=N`.
2. **Build.** Match each required plan leg to its current attempt. For a build, resolve its provider, operation ID, build ID, source revision and artifact digest from the binding or receipt. Use the connected provider's live build detail and event/log reader. Advance its own cursor and inspect the first failing step, exit code and sanitized diagnostic. A leg operation ID is not necessarily a provider build ID. Preserve prior failed attempts as history. Check that the built artifact matches the one tested. If build detail is inaccessible, report the leg status and that gap.
3. **Verify progress.** Follow the matching run in Bob's `output`. Treat each sequence as a bounded replacement tail and ignore old frames. A quiet or interrupted stream can reflect transport loss. A finished stream only says the collector exited. Verify stores normalized observations and rejects raw logs. If streaming is absent use authorized job output and note the missing coverage.
4. **Verify evidence.** Use `verify_report_list` for the enrolled repository and scope or `GET /api/v1/reports` with repositoryId, scopeId, limit and cursor. Match sourceRevision and the CI job's exact runId, including retry and matrix identity. Follow nextCursor if the recent page is insufficient. Record reportId, status, completeness, case counts and relevant provenance. Check expected suites and inventory. Investigate missing, partial, zero-case, failed or conflicting results. Check the applicable Verify verdict against the exact subject digest and policy when the flight requires a gate. A successful upload, temporary bundle receipt or unrelated diagnostic cannot certify the tests.

While monitoring is requested, follow events or repeat bounded observation windows with backoff for transport errors. Update on material transitions. Stop when required jobs and reports settle, the pin changes, access is blocked, a required human decision is reached, or the assigned monitoring window ends. Never wait indefinitely for an unconfigured stream. A request to watch through completion outlasts one CLI window. Report outstanding IDs and the last known state if blocked.

Return the candidate, flight and build attempts, Verify report IDs and what each proves against the intent. Separate observed failures from unavailable evidence. Keep raw credentials, private logs and unrelated test output out of the handoff.
