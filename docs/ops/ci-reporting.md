# Forgejo CI verification and recovery

The serial source-check job has a 30-minute budget. Native run 1166 used its
entire former 20-minute budget despite passing types, lint, tests, and the
deployable gate. Check concurrency remains unchanged.

The checking job saves `ci-report/report.json` and uploads the artifact
`ci-report-<native-run-id>-<attempt>` for 14 days. It contains source identity,
native outcomes and the check-event summary, without the reporting credential.
The separate `Verify CI report` job checks the preserved report against the
Forgejo host, Bob repository, branch, SHA, run ID, visible run number and
attempt. Both the source and research jobs must succeed. A missing report
or stale identity fails verification. PRs and manual runs need no deployment
credential for this step and send no result to ForgeGraph.

Only a push to Forgejo master still feeds the legacy production tracker.
Keep that feed until the Runway cutover has independent health and receipt
evidence. The deployable gate remains separate from CI report validation.

## Verify a preserved result

Download the artifact from the original native run in Forgejo. Use the report
command from that run's exact source revision. Confirm the native main and
research job outcomes first; do not infer success from a partial log or a
green deployable gate. Preserve the native run's original conclusion.

Set these values from that run (the run ID and visible run number differ):

```sh
export CI_CHECK_SHA='<full-source-sha>'
export CI_CHECK_RUN_ID='<native-run-id>'
export CI_CHECK_ATTEMPT='<attempt>'
export GITHUB_REPOSITORY='gmackie/bob'
export GITHUB_SERVER_URL='https://git.forgegraf.com'
export GITHUB_RUN_NUMBER='<visible-run-number>'
export CI_SOURCE_RESULT='<success|failure|cancelled|skipped>'
export CI_RESEARCH_RESULT='<success|failure|cancelled|skipped>'
export CI_REPORT_BRANCH='<original-branch>'
node scripts/ci-report.mjs verify /path/to/downloaded/report.json
```

Offline verification cannot update any job, approve a change or trigger
deployment. Re-run the original checks in Forgejo if the artifact is missing.

Forgejo's artifact protocol is supported by the v3 upload/download actions
used here: https://forgejo.org/docs/v15.0/user/actions/advanced-features/#artifacts
