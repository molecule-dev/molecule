"""Translate the two archived MLCL Chromium results into a Go parity receipt."""

import argparse
import hashlib
import json
import re
from pathlib import Path
from zipfile import ZipFile

DATABASES = {"sqlite": "SQLite", "postgresql": "PostgreSQL"}
JOURNEY = {
    "signupRedirect", "hardReloadSession", "profilePersistence", "uiLogout",
    "privateRedirect", "invalidCredentials", "validLogin",
}
FIELDS = {
    "schemaVersion", "database", "browser", "browserVersion", "checks", "pageErrors",
    "unexpectedApi5xx", "command", "rateLimiter", "redisLifecycle",
}
PROVENANCE_FIELDS = {"runtime", "unchangedClient", "mlclCheck"}
MODULE_CHECKSUM = re.compile(r"h1:[A-Za-z0-9+/]{43}=")
MODULE_VERSION = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?")
REPOSITORY = "molecule-dev/mlcl"
MAX_RECEIPT_BYTES = 32 * 1024


def verify_run(result, database, runtime, module_provenance):
    fields = set(FIELDS)
    if module_provenance:
        fields.update(PROVENANCE_FIELDS)
        if database == "postgresql":
            fields.add("databaseSwap")
    if not isinstance(result, dict) or result.keys() != fields:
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
    if module_provenance:
        verify_module_provenance(result, database, runtime)


def verify_module_provenance(result, database, runtime):
    if result["unchangedClient"] != "passed" or result["mlclCheck"] != "passed":
        raise ValueError(f"{database}: unchanged client or mlcl check did not pass")
    if database == "postgresql" and result["databaseSwap"] != "sqlite-to-postgresql":
        raise ValueError("PostgreSQL: missing SQLite-to-PostgreSQL swap")
    module = result["runtime"]
    if (not isinstance(module, dict) or module.keys() != {"source", "version", "checksum", "goModChecksum"}
            or module["source"] != "go-module" or not isinstance(module["version"], str)
            or not MODULE_VERSION.fullmatch(module["version"])):
        raise ValueError(f"{database}: expected a public Go module in CI")
    if any(not isinstance(module[key], str) or not MODULE_CHECKSUM.fullmatch(module[key]) for key in ("checksum", "goModChecksum")):
        raise ValueError(f"{database}: invalid Go module checksum")
    pseudo = re.search(r"-[0-9]{14}-([0-9a-f]{12})$", module["version"])
    if pseudo and not runtime.startswith(pseudo[1]):
        raise ValueError(f"{database}: public module version does not match the runtime revision")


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
    module_provenance = any(isinstance(result, dict) and "runtime" in result for result in results.values())
    for database in DATABASES:
        verify_run(results[database], database, runtime, module_provenance)
    if module_provenance and results["sqlite"]["runtime"] != results["postgresql"]["runtime"]:
        raise ValueError("Both browser journeys must use the same signed Go module")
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


def archive_results(path, digest):
    expected = {f"go-browser-{database}.json": database for database in DATABASES}
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
            raise ValueError("The browser archive does not match the GitHub Actions digest")
        stream.seek(0)
        with ZipFile(stream) as archive:
            entries = archive.infolist()
            if len(entries) != len(expected) or {entry.filename for entry in entries} != expected.keys():
                raise ValueError("The archive must contain exactly the SQLite and PostgreSQL browser receipts")
            results = {}
            for entry in entries:
                if entry.file_size > MAX_RECEIPT_BYTES:
                    raise ValueError("The browser receipt exceeds the size limit")
                with archive.open(entry) as member:
                    data = member.read(MAX_RECEIPT_BYTES + 1)
                if len(data) > MAX_RECEIPT_BYTES:
                    raise ValueError("The browser receipt exceeds the size limit")
                results[expected[entry.filename]] = json.loads(data)
    return {database: results[database] for database in DATABASES}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--archive", type=Path, help="original MLCL workflow artifact ZIP to verify and read")
    source.add_argument("--directory", type=Path, help="directory with receipts from an independently verified archive")
    parser.add_argument("--revision", required=True, help="full Git SHA of the verified MLCL run")
    parser.add_argument("--runtime", required=True, help="full Git SHA of the published Go module used by MLCL")
    parser.add_argument("--run", type=int, required=True)
    parser.add_argument("--job", type=int, required=True)
    parser.add_argument("--artifact", type=int, required=True)
    parser.add_argument("--sha256", required=True, help="verified GitHub archive hash, without the sha256 prefix")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    results = archive_results(args.archive, args.sha256) if args.archive else {
        database: json.loads((args.directory / f"go-browser-{database}.json").read_text(encoding="utf-8"))
        for database in DATABASES
    }
    data = receipt(args.revision, args.runtime, args.run, args.job, args.artifact, args.sha256, results)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print("Checked both Chromium receipts.")


if __name__ == "__main__":
    main()
