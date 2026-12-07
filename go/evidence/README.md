# Go verification receipts

Each Go receipt records the exact source commit, verification mode, test names, and outcomes from one run. The runner parses Go test events and saves an allowlist of fields. It excludes test output, request data, endpoint URLs, sandbox record identifiers, and environment values.

Use the saved Molecule Cloud environment and its isolated backing services. Enable the documented test opt-ins for the cases in `parity-evidence.json`. The same sandbox naming rules apply when recording a run. Use `go-` for database names, S3 keys, Stripe metadata, and webhook and channel test records. Create a dedicated `codex-test-go-*` SQS queue.

```sh
python3 go/scripts/record-evidence.py --mode local-live --revision HEAD --output /tmp/go-local-live.json
python3 go/scripts/record-evidence.py --mode vendor-live --revision HEAD --output /tmp/go-vendor-live.json
```

A receipt preserves skipped, failed, and missing outcomes. The runner exits unsuccessfully if any selected check lacks a passing result. To cite a passing check in `parity-evidence.json`, add its receipt path to the existing check entry and regenerate the inventory. The drift gate verifies that the named test and receipt outcome match.

Published Chromium receipts use `browser-e2e` and the immutable MLCL verifier revision. A browser receipt must match the test reference in the package inventory. MLCL CI retains the browser outcomes as a workflow artifact.

After confirming the MLCL workflow job passed, use `go/scripts/browser_evidence.py` with its two downloaded JSON files, the full MLCL and Go runtime commits, the GitHub Actions run, job and artifact IDs, and the verified archive SHA-256. The importer validates the generated app command, both databases, Redis, every browser journey step, and both error counters.
