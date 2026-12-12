# One-off validation

Use a temporary probe to explore a risk beyond routine coverage. Examples include comparing a migration on generated data, fuzzing filter inputs or repeating a reconnect sequence hundreds of times. If a failure exposes a lasting regression, reduce it to a small deterministic test in the normal suite and keep the expensive sweep temporary.

1. Record the intent revision, criterion, tested code identity, environment, oracle, seed and input count. Define what would disprove the criterion. Prefer an independent reference or invariant over a copy of the implementation.
2. Create a unique private directory outside the checkout, e.g. `proof_dir=$(mktemp -d)`. Choose a name outside test discovery and pass the probe path explicitly. Supply the source root explicitly if the probe needs imports. Keep production credentials and customer data out. Run a known failing control when practical so a broken harness cannot look green.
3. Record the exact command, pass/fail counts, exit code, minimized failures and a sanitized result or checksum. A timeout or zero executed cases is inconclusive. Verify normal discovery and the change list exclude the temporary files. Remove only scratch files you created once evidence is preserved.
4. For authorized Verify collection use a separately enrolled scope such as `temporary-proof`, a separate config with `defaultLifetime` set to `temporary` and a distinct cohort workflow. Keep the normal suite and baseline unchanged. Do not pass a clean HEAD to represent a dirty tree.

If specifically authorized to upload temporary evidence, archive only reviewed inputs, reproduction instructions and sanitized results. Use the pinned collector, for example from a clean checkout

```sh
node "$VERIFY_DIR/scripts/verify-ci.mjs" evidence \
  --config .verify/temporary.config.json --input "$proof_dir/proof.tgz" \
  --summary "C1 offline filter randomized comparison" --retention-days 7
```

Verify the returned bundle ID, scope, source revision, byte count, SHA-256, stored status and expiry. The collector supports at most 8 MiB and 1–30 days. Registration alone does not prove storage. Storage does not prove execution. Keep a local proof when upload is unavailable or outside scope.
