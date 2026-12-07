"""Translate the two archived MLCL Chromium results into a Go parity receipt."""

import argparse
import json
import re
from pathlib import Path

DATABASES = {"sqlite": "SQLite", "postgresql": "PostgreSQL"}
JOURNEY = {
    "signupRedirect", "hardReloadSession", "profilePersistence", "uiLogout",
    "privateRedirect", "invalidCredentials", "validLogin",
}
FIELDS = {
    "schemaVersion", "database", "browser", "browserVersion", "checks", "pageErrors",
    "unexpectedApi5xx", "command", "rateLimiter", "redisLifecycle",
}
REPOSITORY = "molecule-dev/mlcl"


def verify_run(result, database):
    if not isinstance(result, dict) or result.keys() != FIELDS:
        raise ValueError(f"{database}: unexpected browser receipt fields")
    if type(result["schemaVersion"]) is not int or result["schemaVersion"] != 1 or result["database"] != database:
        raise ValueError(f"{database}: unexpected browser receipt revision or database")
    if result["browser"] != "chromium" or not isinstance(result["browserVersion"], str) or not re.fullmatch(
        r"[0-9]{1,4}(?:\.[0-9]{1,5}){2,3}", result["browserVersion"]
    ):
        raise ValueError(f"{database}: missing the actual Chromium version")
    if result["command"] != "npm run test:e2e" or result["rateLimiter"] != "redis" or result["redisLifecycle"] != "passed":
        raise ValueError(f"{database}: generated test command or Redis verification was absent")
    if any(type(result[name]) is not int or result[name] != 0 for name in ("pageErrors", "unexpectedApi5xx")):
        raise ValueError(f"{database}: the browser reported application errors")
    checks = result["checks"]
    if not isinstance(checks, dict) or checks.keys() != JOURNEY or any(value is not True for value in checks.values()):
        raise ValueError(f"{database}: one or more browser journey checks are absent or did not pass")


def receipt(revision, runtime, run, job, artifact, digest, results):
    for value in (revision, runtime):
        if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{40}", value):
            raise ValueError("An immutable MLCL and Molecule commit are required")
    if any(type(number) is not int or number < 1 for number in (run, job, artifact)):
        raise ValueError("A GitHub Actions run, job and artifact are required")
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("The downloaded archive SHA-256 is required")
    if not isinstance(results, dict) or results.keys() != DATABASES.keys():
        raise ValueError("Both SQLite and PostgreSQL browser results are required")
    for database in DATABASES:
        verify_run(results[database], database)
    source = f"https://github.com/{REPOSITORY}/blob/{revision}/scripts/verify-go-backend.mjs"
    return {
        "schemaVersion": 1,
        "repository": REPOSITORY,
        "revision": revision,
        "runtimeRevision": runtime,
        "mode": "browser-e2e",
        "run": run,
        "job": job,
        "artifact": artifact,
        "archiveSha256": digest,
        "results": results,
        "checks": [
            {"url": source, "case": f"Generated React Chromium journey on {label}", "status": "passed"}
            for label in DATABASES.values()
        ],
    }


def verify_receipt(data):
    fields = {"revision", "runtimeRevision", "run", "job", "artifact", "archiveSha256", "results"}
    if not fields.issubset(data):
        raise ValueError("Missing browser receipt provenance")
    expected = receipt(data["revision"], data["runtimeRevision"], data["run"], data["job"],
                       data["artifact"], data["archiveSha256"], data["results"])
    if data != expected:
        raise ValueError("Invalid browser receipt source or test evidence")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True, help="directory containing the two downloaded MLCL workflow receipts")
    parser.add_argument("--revision", required=True, help="full Git SHA of the verified MLCL run")
    parser.add_argument("--runtime", required=True, help="full Git SHA of the published Go module used by MLCL")
    parser.add_argument("--run", type=int, required=True)
    parser.add_argument("--job", type=int, required=True)
    parser.add_argument("--artifact", type=int, required=True)
    parser.add_argument("--sha256", required=True, help="verified GitHub archive hash, without the sha256 prefix")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    results = {
        database: json.loads((args.directory / f"go-browser-{database}.json").read_text(encoding="utf-8"))
        for database in DATABASES
    }
    data = receipt(args.revision, args.runtime, args.run, args.job, args.artifact, args.sha256, results)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print("Checked both Chromium receipts.")


if __name__ == "__main__":
    main()
