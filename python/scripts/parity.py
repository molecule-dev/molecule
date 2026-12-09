"""Inventory every Molecule API workspace and render its Python parity scorecard."""

import argparse
import json
import re
from collections import Counter
from functools import cache
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
PYTHON = ROOT / "python"
STATUSES = ("unported", "partial", "verified")
MODES = {
    "contract",
    "stub-server",
    "local-live",
    "vendor-live",
    "client-e2e",
    "browser-e2e",
}
BROWSER_CHECKS = {
    "signup",
    "database-backed-session-reload",
    "profile-update",
    "signout",
    "private-route-redirect",
    "invalid-login",
    "valid-login",
    "mlcl-check",
    "database-swap",
}
BROWSER_SERVICES = {"redis", "meilisearch", "chroma"}
LOCAL_SUITE_SERVICES = BROWSER_SERVICES | {
    "sqlite",
    "postgresql",
    "pgvector",
    "memcached",
    "typesense",
    "elasticsearch",
    "rabbitmq",
    "sqs-emulator",
    "docker",
}
RESOURCE_SCHEMAS = {
    "ai-conversation": ["conversations"],
    "activity-feed": ["activity-feeds"],
    "address": ["addresses"],
    "api-key": ["api_keys"],
    "article": ["articles"],
    "bookmark": ["bookmarks"],
    "cart": ["carts", "cart_coupons"],
    "comment": ["comments", "comment_numbers"],
    "device": ["devices"],
    "device-auth-token": ["device_auth_tokens"],
    "event-type": ["event_types"],
    "feature-flag": ["feature_flags"],
    "firmware": ["firmware"],
    "follow": ["follows"],
    "forum-thread": ["forum_threads"],
    "inventory": ["inventory"],
    "invoice": ["invoices"],
    "booking": ["bookings"],
    "property": ["properties"],
    "room-type": ["room-types"],
    "course": ["courses"],
    "grade": ["grades"],
    "readings": ["readings"],
    "medication": ["medications"],
    "meeting": ["meetings"],
    "journal-entry": ["journal_entries"],
    "message": ["messages"],
    "notification": ["notifications"],
    "notifications-preferences": ["notifications_preferences"],
    "order": ["orders"],
    "payment": ["payments"],
    "payment-method": ["payment_methods"],
    "product": ["products"],
    "project": ["projects"],
    "reaction": ["reactions"],
    "reputation": ["reputation_scores", "reputation_events", "badges"],
    "review": ["reviews"],
    "share": ["resource-shares", "resource-share-links"],
    "status-page": ["services", "checks", "incidents", "uptimeWindows"],
    "streak": ["streaks"],
    "subscriber": ["subscribers"],
    "tag": ["tags"],
    "task": ["tasks"],
    "template": ["resource-templates"],
    "thread": ["threads"],
    "trash": ["trashedItems"],
    "user": ["users", "usersSecrets"],
    "version-history": ["versions"],
    "wiki-page": ["wiki_pages"],
    "workspace": ["workspaces"],
}
SCHEMA_SOURCES = {
    "bonds": {"workflow/database": ["workflow"]},
    "resources": RESOURCE_SCHEMAS,
    "utilities": {
        "leaderboard": ["leaderboard_events"],
        "realtime-rooms": ["realtime_rooms"],
    },
}


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def scan_packages() -> dict:
    """Use the same workspace patterns as npm and validate package identity."""
    packages = {}
    workspace_patterns = load_json(ROOT / "package.json")["workspaces"]
    manifests = {
        path
        for pattern in workspace_patterns
        if pattern.startswith("packages/api/")
        for path in ROOT.glob(f"{pattern}/package.json")
    }
    evidence = load_json(PYTHON / "parity-evidence.json")
    for path in sorted(manifests):
        manifest = load_json(path)
        name = manifest["name"]
        if not name.startswith("@molecule/api-") or name in packages:
            raise ValueError(f"Invalid or duplicate API package {name} in {path}")
        relative = path.parent.relative_to(ROOT)
        dependencies = {
            dependency
            for field in ("dependencies", "peerDependencies", "optionalDependencies")
            for dependency in manifest.get(field, {})
            if dependency.startswith("@molecule/api-")
        }
        port = evidence.get(name)
        if port is not None:
            validate_evidence(name, port)
        packages[name] = {
            "group": relative.parts[2],
            "source": relative.as_posix(),
            "version": manifest["version"],
            "dependencies": sorted(dependencies),
            "status": port["status"] if port else "unported",
            **(
                {"evidence": port["checks"], "implementation": port["implementation"]}
                if port
                else {}
            ),
        }
    unknown = evidence.keys() - packages.keys()
    if unknown:
        raise ValueError(
            f"Evidence refers to unknown packages: {', '.join(sorted(unknown))}"
        )
    if not packages:
        raise ValueError("No API workspace manifests were found")
    return dict(sorted(packages.items()))


def validate_evidence(name: str, port: dict) -> None:
    """Require existing code and explicit test evidence for each recorded port."""
    if (
        port["status"] not in STATUSES[1:]
        or not port["checks"]
        or not port["implementation"]
    ):
        raise ValueError(f"Incomplete evidence for {name}")
    paths = list(port["implementation"])
    for check in port["checks"]:
        if check["mode"] not in MODES or not check["case"].strip():
            raise ValueError(f"Invalid verification evidence for {name}")
        if "path" in check:
            paths.append(check["path"])
            if (
                check["mode"] == "browser-e2e"
                or check["path"] == "python/evidence/browser-e2e.json"
            ):
                validate_browser_receipt(check["path"])
            elif check["mode"] in {"local-live", "vendor-live"} and check[
                "path"
            ].startswith("python/evidence/"):
                validate_live_receipt(check["path"], check["mode"])
        elif check["mode"] == "client-e2e" and "url" in check:
            source = urlsplit(check["url"])
            if (
                source.scheme != "https"
                or source.netloc != "github.com"
                or not source.path.startswith("/molecule-dev/mlcl/")
            ):
                raise ValueError(f"Invalid external client verification URL for {name}")
        else:
            raise ValueError(f"A verification case needs a source for {name}")
    for relative in paths:
        path = (ROOT / relative).resolve()
        if not path.is_relative_to(ROOT) or not path.is_file():
            raise ValueError(f"Missing evidence file for {name}: {relative}")


@cache
def validate_browser_receipt(relative: str) -> None:
    """Require a complete Chromium matrix with passing scaffold smoke tests."""
    path = (ROOT / relative).resolve()
    if not path.is_relative_to(PYTHON / "evidence") or path.suffix != ".json":
        raise ValueError(
            f"Browser verification requires a receipt in python/evidence: {relative}"
        )
    receipt = load_json(path)
    fields = {
        "schemaVersion",
        "mode",
        "backendRevision",
        "cliRevision",
        "checks",
        "runs",
    }
    versions = (receipt.get("backendRevision", ""), receipt.get("cliRevision", ""))
    if (
        set(receipt) not in (fields, fields | {"githubActions"})
        or receipt.get("schemaVersion") != 1
        or receipt.get("mode") != "browser-e2e"
        or any(not re.fullmatch(r"[0-9a-f]{40}", version) for version in versions)
        or set(receipt.get("checks", [])) not in (BROWSER_CHECKS, BROWSER_CHECKS | {"task-crud"})
    ):
        raise ValueError(f"Incomplete browser verification receipt: {relative}")

    if "githubActions" in receipt:
        origin = receipt["githubActions"]
        identifiers = {"runId", "jobId", "artifactId"}
        if (
            set(origin) != identifiers | {"sha256"}
            or any(
                type(origin[key]) is not int or origin[key] <= 0 for key in identifiers
            )
            or not re.fullmatch(r"[0-9a-f]{64}", origin["sha256"])
        ):
            raise ValueError(
                f"Invalid browser verification artifact metadata: {relative}"
            )

    runs = set()
    if len(receipt["runs"]) != 3:
        raise ValueError(
            f"Expected exactly three browser verification scenarios: {relative}"
        )
    for run in receipt.get("runs", []):
        if (
            set(run)
            != {
                "database",
                "services",
                "chromium",
                "pageErrors",
                "api5xx",
                "scaffoldPlaywrightPassed",
            }
            or not re.fullmatch(r"\d+(\.\d+){3}", run["chromium"])
            or run["pageErrors"] != 0
            or run["api5xx"] != 0
            or run["scaffoldPlaywrightPassed"] != 2
        ):
            raise ValueError(f"Unsuccessful browser verification run: {relative}")
        runs.add((run["database"], frozenset(run["services"])))
    expected = {
        ("sqlite", frozenset()),
        ("postgresql", frozenset(BROWSER_SERVICES | {"rabbitmq"})),
        ("postgresql", frozenset(BROWSER_SERVICES | {"sqs-emulator"})),
    }
    if runs != expected:
        raise ValueError(f"Incomplete browser service matrix: {relative}")


@cache
def validate_live_receipt(relative: str, mode: str) -> None:
    """Validate the revision, test locator, and sanitized live verification fields."""
    path = (ROOT / relative).resolve()
    if not path.is_relative_to(PYTHON / "evidence") or path.suffix != ".json":
        raise ValueError(
            f"Live verification requires a JSON receipt in python/evidence: {relative}"
        )
    receipt = load_json(path)
    if receipt.get("environment") == "github-actions":
        origin = receipt.get("githubActions", {})
        identifiers = {"runId", "jobId", "artifactId"}
        services = {
            "test_live_docker_compose_lifecycle": ["docker-compose", "postgresql"],
            "test_live_generated_python_api_image": ["docker-buildkit", "fastapi"],
        }
        if (
            set(receipt)
            != {
                "schemaVersion",
                "mode",
                "backendRevision",
                "environment",
                "case",
                "services",
                "passed",
                "githubActions",
            }
            or receipt["schemaVersion"] != 1
            or receipt["mode"] != mode
            or mode != "local-live"
            or not re.fullmatch(r"[0-9a-f]{40}", receipt["backendRevision"])
            or not isinstance(receipt["case"], str)
            or receipt["case"] not in services
            or receipt["services"] != services[receipt["case"]]
            or type(receipt["passed"]) is not int
            or receipt["passed"] != 1
            or not isinstance(origin, dict)
            or set(origin) != identifiers | {"sha256"}
            or any(
                type(origin[key]) is not int or origin[key] <= 0 for key in identifiers
            )
            or not re.fullmatch(r"[0-9a-f]{64}", origin["sha256"])
        ):
            raise ValueError(f"Invalid hosted deployment receipt: {relative}")
        return
    if receipt.get("suite") == "mlcl-python-contracts-isolated-replay":
        phases = (
            "project-archives-and-deployment",
            "model-hosting",
            "resource-infrastructure",
        )
        if (
            set(receipt)
            != {
                "schemaVersion", "mode", "suite", "backendRevision", "cliRevision",
                "registryEntries", "exitCode", "result", "originalAttempt", "checks",
                "verifierSha256",
            }
            or receipt["schemaVersion"] != 1
            or receipt["mode"] != mode
            or mode != "local-live"
            or any(
                not re.fullmatch(r"[0-9a-f]{40}", receipt[key])
                for key in ("backendRevision", "cliRevision")
            )
            or type(receipt["registryEntries"]) is not int
            or receipt["registryEntries"] <= 0
            or receipt["result"] != "passed"
            or receipt["exitCode"] != 0
            or receipt["originalAttempt"] != {
                "exitCode": 1, "stoppedAt": phases[0], "runnerError": "ENOSPC",
            }
            or receipt["checks"] != [{"phase": phase, "exitCode": 0} for phase in phases]
            or not re.fullmatch(r"[0-9a-f]{64}", receipt["verifierSha256"])
        ):
            raise ValueError(f"Invalid isolated CLI replay receipt: {relative}")
        return
    if "suite" in receipt:
        counts = receipt.get("tests")
        services = receipt.get("services")
        fields = {
            "schemaVersion", "mode", "backendRevision", "suite", "tests", "services",
        }
        if (
            set(receipt) - {"excluded"} not in (fields, fields | {"firstRun", "replay"})
            or receipt["schemaVersion"] != 1
            or receipt["mode"] != mode
            or mode != "local-live"
            or receipt["suite"] != "python/tests"
            or not re.fullmatch(r"[0-9a-f]{40}", receipt["backendRevision"])
            or not isinstance(counts, dict)
            or set(counts) != {"passed", "skipped", "failed"}
            or any(type(count) is not int or count < 0 for count in counts.values())
            or counts["passed"] == 0
            or counts["failed"] != 0
            or not isinstance(services, list)
            or any(not isinstance(service, str) for service in services)
            or len(services) != len(set(services))
            or not LOCAL_SUITE_SERVICES
            <= set(services)
            <= LOCAL_SUITE_SERVICES | {"garage-s3", "mysql", "pglite", "wrangler-d1"}
        ):
            raise ValueError(f"Invalid local suite verification data: {relative}")
        if "excluded" in receipt:
            excluded = receipt["excluded"]
            if (
                not isinstance(excluded, list)
                or not excluded
                or any(
                    not isinstance(entry, dict)
                    or set(entry) != {"case", "reason"}
                    or not isinstance(entry["case"], str)
                    or not re.fullmatch(
                        r"tests\.[\w.]+\.test_\w+(?:\[[\w.-]+\])?", entry["case"]
                    )
                    or not isinstance(entry["reason"], str)
                    or not entry["reason"].strip()
                    for entry in excluded
                )
                or len({entry["case"] for entry in excluded}) != len(excluded)
            ):
                raise ValueError(f"Invalid local suite exclusions: {relative}")
        if "replay" in receipt:
            first_run = receipt["firstRun"]
            replay = receipt["replay"]
            if (
                not isinstance(first_run, dict)
                or set(first_run) != {"passed", "skipped", "interrupted"}
                or any(type(count) is not int or count < 0 for count in first_run.values())
                or not isinstance(replay, dict)
                or set(replay) != {"reason", "passed"}
                or not isinstance(replay["reason"], str)
                or not replay["reason"].strip()
                or not isinstance(replay["passed"], list)
                or not replay["passed"]
                or any(
                    not isinstance(case, str)
                    or not re.fullmatch(r"tests\.[\w.]+\.test_\w+(?:\[[\w.-]+\])?", case)
                    for case in replay["passed"]
                )
                or len(set(replay["passed"])) != first_run["interrupted"]
                or len(replay["passed"]) != first_run["interrupted"]
                or first_run["passed"] + first_run["interrupted"] != counts["passed"]
                or first_run["skipped"] != counts["skipped"]
            ):
                raise ValueError(f"Invalid local suite replay data: {relative}")
        return
    test, _, case = receipt.get("test", "").partition("::")
    test_path = (ROOT / test).resolve()
    operations = receipt.get("operations")
    if (
        receipt.get("schemaVersion") != 1
        or receipt.get("mode") != mode
        or receipt.get("result") != "passed"
        or not re.fullmatch(r"[0-9a-f]{40}", receipt.get("backendRevision", ""))
        or not test_path.is_relative_to(PYTHON / "tests")
        or not test_path.is_file()
        or not re.fullmatch(r"test_[A-Za-z0-9_]+", case)
        or not isinstance(operations, list)
        or not operations
    ):
        raise ValueError(f"Incomplete live verification receipt: {relative}")
    common = {
        "schemaVersion",
        "mode",
        "backendRevision",
        "test",
        "result",
        "operations",
    }
    if receipt.get("service") == "docker-engine":
        if (
            receipt.keys()
            - common
            - {"service", "engineApiVersion", "image", "cgroupDriver"}
            or not re.fullmatch(r"1\.[0-9]+", receipt.get("engineApiVersion", ""))
            or not re.fullmatch(
                r"[a-z0-9.:/-]+@sha256:[0-9a-f]{64}", receipt.get("image", "")
            )
            or (
                "cgroupDriver" in receipt
                and receipt["cgroupDriver"] not in {"none", "cgroupfs", "systemd"}
            )
            or any(
                not isinstance(item, str)
                or not re.fullmatch(r"[a-z]+(?:-[a-z]+)*", item)
                for item in operations
            )
        ):
            raise ValueError(f"Invalid Docker Engine verification data: {relative}")
    elif receipt.get("service") == "bge-cpu":
        fields = {"service", "model", "modelRevision", "weightsSha256", "absoluteTolerance"}
        if (
            receipt.keys() != common | fields
            or mode != "local-live"
            or case != "test_bge_small_matches_original_cpu_worker"
            or receipt["model"] != "Xenova/bge-small-en-v1.5"
            or not re.fullmatch(r"[a-f0-9]{40}", receipt["modelRevision"])
            or not re.fullmatch(r"[a-f0-9]{64}", receipt["weightsSha256"])
            or receipt["absoluteTolerance"] != 0.00001
            or operations != [
                "offline-batched-inference",
                "normalized-cls",
                "unnormalized-mean",
                "overlength-token-truncation",
                "unpooled-output-rejection",
            ]
        ):
            raise ValueError(f"Invalid BGE CPU verification data: {relative}")
    elif receipt.get("service") == "embeddinggemma-cpu":
        fields = {"service", "model", "modelRevision", "weightsSha256", "minimumCosine"}
        weights = receipt["weightsSha256"]
        if (
            receipt.keys() != common | fields
            or mode != "local-live"
            or case != "test_embeddinggemma_multimodal_matches_original_cpu_model"
            or receipt["model"] != "onnx-community/embeddinggemma-2-ONNX"
            or not re.fullmatch(r"[a-f0-9]{40}", receipt["modelRevision"])
            or not isinstance(weights, dict)
            or set(weights) != {"text", "image", "audio"}
            or any(not re.fullmatch(r"[a-f0-9]{64}", sha) for sha in weights.values())
            or receipt["minimumCosine"] != 0.999
            or operations != [
                "offline-query-and-documents", "image", "audio", "interleaved-media",
                "matryoshka-truncation",
            ]
        ):
            raise ValueError(f"Invalid EmbeddingGemma CPU verification data: {relative}")
    elif receipt.get("service") == "whistle-cpu":
        fields = {
            "service",
            "nativeVersion",
            "nativeEngineRevision",
            "wasmRevision",
            "assetSha256",
            "timestampToleranceMs",
        }
        assets = receipt.get("assetSha256", {})
        if (
            receipt.keys() != common | fields
            or case != "test_live_whistle_native_matches_original_cpu_model"
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["nativeVersion"])
            or not re.fullmatch(r"[a-f0-9]{40}", receipt["nativeEngineRevision"])
            or not re.fullmatch(r"[a-f0-9]{40}", receipt["wasmRevision"])
            or not isinstance(assets, dict)
            or set(assets) != {"weights", "wasm", "glue", "audio"}
            or any(
                not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha)
                for sha in assets.values()
            )
            or receipt["timestampToleranceMs"] != 80
            or operations != ["batch-transcription", "word-timestamps", "stream-transcription"]
        ):
            raise ValueError(f"Invalid Whistle CPU verification data: {relative}")
    elif receipt.get("service") == "docker-buildkit":
        if (
            receipt.keys() != common | {"service", "pythonImage", "uvImage", "runtimeUser"}
            or case != "test_live_generated_python_api_image"
            or not re.fullmatch(r"python:3\.\d+\.\d+-slim", receipt["pythonImage"])
            or not re.fullmatch(r"ghcr\.io/astral-sh/uv:\d+\.\d+\.\d+", receipt["uvImage"])
            or type(receipt["runtimeUser"]) is not int
            or receipt["runtimeUser"] <= 0
            or operations != ["locked-image-build", "non-root-fastapi-health"]
        ):
            raise ValueError(f"Invalid Python deployment image verification data: {relative}")
    elif receipt.get("service") == "docker-compose":
        if (
            receipt.keys()
            != common
            | {"service", "composeVersion", "webFixtureImage", "databaseImage"}
            or not re.fullmatch(r"2\.[0-9]+\.[0-9]+", receipt["composeVersion"])
            or not re.fullmatch(
                r"busybox@sha256:[0-9a-f]{64}", receipt["webFixtureImage"]
            )
            or not re.fullmatch(
                r"postgres@sha256:[0-9a-f]{64}", receipt["databaseImage"]
            )
            or operations
            != [
                "native-config-validation",
                "start-fixture-web-and-postgresql",
                "postgresql-query",
                "published-port-http",
                "health-and-logs",
                "list-and-remove",
            ]
        ):
            raise ValueError(f"Invalid Docker Compose verification data: {relative}")
    elif receipt.get("service") == "bergamot":
        if (
            receipt.keys()
            != common
            | {"service", "runtimePackage", "runtimeVersion", "source", "target"}
            or receipt["runtimePackage"] != "@molecule/api-ai-translation-bergamot"
            or receipt["runtimeVersion"] != "1.1.3"
            or (receipt["source"], receipt["target"]) != ("en", "de")
            or operations
            != ["model-registry", "cpu-translation", "protected-literal", "usage"]
        ):
            raise ValueError(f"Invalid Bergamot verification data: {relative}")
    elif receipt.get("service") == "redis":
        expected = {
            "test_redis_environment_and_connections_share_namespaced_budget": [
                "connection-url",
                "connection-host-and-port",
                "shared-namespace",
                "admission-and-refusal",
                "refund",
                "reset",
            ],
            "test_redis_tag_index_interoperates_with_pinned_node_provider": [
                "node-reads-python-value",
                "node-invalidates-python-tag",
                "python-reads-node-value",
                "python-invalidates-node-tag",
            ],
        }.get(case)
        if (
            receipt.keys() != common | {"service", "serviceVersion"}
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["serviceVersion"])
            or operations != expected
        ):
            raise ValueError(f"Invalid Redis verification data: {relative}")
    elif receipt.get("service") == "typesense":
        if (
            receipt.keys() != common | {"service", "serviceVersion"}
            or not re.fullmatch(r"\d+\.\d+(?:\.\d+)?", receipt["serviceVersion"])
            or case != "test_live_typesense_contract"
            or operations
            != [
                "authenticated-index-lifecycle",
                "document-retrieval",
                "bulk-index-with-partial-failure",
                "filters-facets-and-sorting",
                "highlighting-and-pagination",
                "document-deletion",
            ]
        ):
            raise ValueError(f"Invalid Typesense verification data: {relative}")
    elif receipt.get("service") == "wrangler-d1":
        canonical_operations = [
            "numbered-parameters",
            "atomic-batch-commit-and-rollback",
            "unique-partial-index",
            "cascading-delete-count",
            "bonded-store-crud",
        ]
        if (
            receipt.keys() != common | {"service", "serviceVersion", "miniflareVersion"}
            or mode != "local-live"
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["serviceVersion"])
            or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-z0-9.]+)?", receipt["miniflareVersion"])
            or case != "test_live_workers_d1_binding_rolls_back_the_entire_batch"
            or operations not in (
                canonical_operations,
                canonical_operations + ["node-python-read-write", "generated-uuid"],
            )
        ):
            raise ValueError(f"Invalid Wrangler D1 verification data: {relative}")
    elif receipt.get("service") == "pglite":
        if (
            receipt.keys() != common | {"service", "serviceVersion"}
            or mode != "local-live"
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["serviceVersion"])
            or case != "test_pglite_shares_persistent_tables_and_rollback_with_original_node_pool"
            or operations != [
                "node-insert",
                "node-rollback",
                "python-reopen-and-read",
                "python-insert",
                "python-savepoint-rollback",
                "node-reopen-and-read",
            ]
        ):
            raise ValueError(f"Invalid PGlite verification data: {relative}")
    elif receipt.get("service") in {"duckdb", "mysql"}:
        expected_case, expected_operations = {
            "duckdb": (
                "test_duckdb_matches_original_queries_and_reopens_same_file",
                ["node-write", "python-reopen-and-write", "node-reopen-and-read", "rollback", "typed-json-and-integer-results"],
            ),
            "mysql": (
                "test_live_mysql_shares_typed_rows_and_transactions_with_original",
                ["node-python-read-write", "parameter-binding", "rollback", "typed-column-metadata"],
            ),
        }[receipt["service"]]
        if (
            receipt.keys() != common | {"service", "serviceVersion"}
            or mode != "local-live"
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["serviceVersion"])
            or case != expected_case
            or operations != expected_operations
        ):
            raise ValueError(f"Invalid database interchange verification data: {relative}")
    elif receipt.get("service") in {"chroma", "pgvector"}:
        expected = {
            "chroma": (
                "test_live_chroma_shares_collection_with_original_sdk",
                r"chromadb/chroma@sha256:[0-9a-f]{64}",
            ),
            "pgvector": (
                "test_pgvector_shares_live_tables_with_original_provider",
                r"pgvector/pgvector@sha256:[0-9a-f]{64}",
            ),
        }
        expected_case, image_pattern = expected[receipt["service"]]
        if (
            receipt.keys() != common | {"service", "serviceVersion", "image"}
            or mode != "local-live"
            or case != expected_case
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["serviceVersion"])
            or not re.fullmatch(image_pattern, receipt["image"])
            or operations != [
                "node-create-and-insert", "python-fetch-and-insert",
                "node-filtered-query-fetch-and-delete", "python-verifies-delete",
            ]
        ):
            raise ValueError(f"Invalid vector store verification data: {relative}")
    elif receipt.get("service") == "garage-s3":
        expected = {
            "test_s3_live_streams_to_a_local_compatible_service": [
                "authenticated-multipart-upload",
                "metadata-lookup",
                "byte-exact-readback",
                "object-deletion",
            ],
            "test_project_archive_in_live_s3_storage": [
                "archive-publication",
                "manifest-validation",
                "archive-restore",
                "archive-removal",
            ],
            "test_s3_deploy_target_live": [
                "release-publication",
                "duplicate-release-refusal",
                "manifest-lookup",
                "selective-release-removal",
            ],
        }.get(case)
        if (
            receipt.keys() != common | {"service", "serviceVersion", "image"}
            or mode != "local-live"
            or not re.fullmatch(r"\d+\.\d+\.\d+", receipt["serviceVersion"])
            or not re.fullmatch(r"dxflrs/garage@sha256:[0-9a-f]{64}", receipt["image"])
            or operations != expected
        ):
            raise ValueError(f"Invalid Garage S3 verification data: {relative}")
    elif (vendor := receipt.get("vendor")) in {"open-meteo", "ecb", "nominatim", "photon"}:
        expected = {
            "open-meteo": (
                "test_open_meteo_live",
                [["current-conditions", "daily-forecast", "hourly-forecast"]],
            ),
            "nominatim": (
                "test_openstreetmap_live",
                [["forward-geocoding", "reverse-geocoding"]],
            ),
            "photon": (
                "test_openstreetmap_live",
                [["forward-geocoding", "reverse-geocoding"]],
            ),
            "ecb": (
                "test_live_ecb_reference_feed",
                [
                    ["daily-eur-reference-rates"],
                    ["daily-eur-reference-rates", "historical-eur-reference-rates"],
                ],
            ),
        }
        expected_case, allowed_operations = expected[vendor]
        if (
            receipt.keys() != common | {"vendor"}
            or mode != "vendor-live"
            or case != expected_case
            or operations not in allowed_operations
        ):
            raise ValueError(f"Invalid vendor verification data: {relative}")
    elif receipt.get("vendor") == "public-metadata" and (
        receipt.keys() != common | {"vendor"}
        or mode != "vendor-live"
        or case != "test_live_public_metadata"
        or operations
        != [
            {"operation": "link-preview", "host": "www.iana.org"},
            {"operation": "oembed-video", "host": "vimeo.com"},
            {"operation": "oembed-rich", "host": "open.spotify.com"},
        ]
    ):
        raise ValueError(f"Invalid public metadata verification data: {relative}")
    elif receipt.get("vendor") == "github" and (
        receipt.keys() - common - {"vendor"}
        or any(
            not isinstance(item, dict)
            or set(item) != {"operation", "repository"}
            or item["operation"] != "authenticated-repository-lookup"
            or item["repository"] not in {"molecule-dev/molecule", "molecule-dev/mlcl"}
            for item in operations
        )
    ):
        raise ValueError(f"Invalid GitHub verification data: {relative}")


def scorecard(packages: dict) -> str:
    by_group = {}
    modes = Counter()
    for package in packages.values():
        by_group.setdefault(package["group"], Counter())[package["status"]] += 1
        modes.update({check["mode"] for check in package.get("evidence", [])})
    totals = Counter(package["status"] for package in packages.values())
    rows = [
        "# Python API parity",
        "",
        "Generated by `python3 python/scripts/parity.py`. Run it with `--check` to check for drift.",
        "",
        "| API package group | Total | Verified | Partial | Unported |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    rows.extend(
        f"| {group} | {sum(counts.values())} | {counts['verified']} | {counts['partial']} | {counts['unported']} |"
        for group, counts in sorted(by_group.items())
    )
    rows.extend(
        [
            (
                f"| **All packages** | **{len(packages)}** | **{totals['verified']}** | "
                f"**{totals['partial']}** | **{totals['unported']}** |"
            ),
            "",
            "A verified package has evidence for its public contract. A partial package covers a subset of that contract.",
            "Evidence modes count packages and may overlap.",
            "",
            "| Verification mode | Packages with evidence |",
            "| --- | ---: |",
            *(f"| {mode} | {modes[mode]} |" for mode in sorted(MODES)),
            "",
            "Package-level implementation and test references are in [parity.json](parity.json).",
            "The [configured vendor coverage](evidence/molecule-cloud-vendor-coverage-2026-12-09.json) records credential bindings by name, exercised operations, and account limits.",
            "",
        ]
    )
    return "\n".join(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="fail if the generated files differ"
    )
    args = parser.parse_args()
    packages = scan_packages()
    outputs = {
        PYTHON / "parity.json": json.dumps(
            {"schemaVersion": 1, "packages": packages}, indent=2
        )
        + "\n",
        PYTHON / "PARITY.md": scorecard(packages),
    }
    for group, packages_for_schema in SCHEMA_SOURCES.items():
        for package, tables in packages_for_schema.items():
            for table in tables:
                source = (
                    ROOT
                    / "packages/api"
                    / group
                    / package
                    / "src/__setup__"
                    / f"{table}.sql"
                )
                outputs[PYTHON / "src/molecule_api/schemas" / source.name] = (
                    source.read_text(encoding="utf-8")
                )
    if args.check:
        stale = [
            p.name
            for p, expected in outputs.items()
            if not p.exists() or p.read_text() != expected
        ]
        if stale:
            parser.exit(
                1,
                f"Stale Python API parity files: {', '.join(stale)}. Regenerate without --check.\n",
            )
    else:
        for path, content in outputs.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
    print(f"Python parity inventory covers {len(packages)} Molecule API packages.")


if __name__ == "__main__":
    main()
