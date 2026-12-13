"""Inventory every Molecule API workspace and render its Java parity scorecard."""

import argparse
import subprocess
import xml.etree.ElementTree as ET
import json
import re
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
JAVA = ROOT / "java"
STATUSES = ("unported", "partial", "verified")
MODES = {"contract", "stub-server", "local-live", "vendor-live", "credential-live", "client-e2e"}
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def semver_tuple(value):
    if not isinstance(value, str):
        return None
    match = SEMVER_RE.fullmatch(value)
    return tuple(int(part) for part in match.groups()) if match else None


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
    evidence = load_json(JAVA / "parity-evidence.json")
    pins = load_json(JAVA / "reference/package.json")["dependencies"]
    locked = load_json(JAVA / "reference/package-lock.json")["packages"]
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
            if port["status"] == "verified":
                pin = pins.get(name)
                pin_v = semver_tuple(pin)
                ws_v = semver_tuple(manifest["version"])
                published = locked.get("node_modules/" + name, {})
                if (
                    pin_v is None
                    or ws_v is None
                    or pin_v > ws_v
                    or published.get("version") != pin
                    or not published.get("integrity", "").startswith("sha512-")
                    or not published.get("resolved", "").startswith("https://registry.npmjs.org/")
                ):
                    raise ValueError(f"{name} needs a published reference at <= {manifest['version']}")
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
    for relative in port["implementation"]:
        evidence_path(name, relative)
    for check in port["checks"]:
        if check["mode"] not in MODES or not check["case"].strip():
            raise ValueError(f"Invalid verification evidence for {name}")
        if "path" in check:
            path = evidence_path(name, check["path"])
            if path.suffix == ".java":
                validate_java_test(name, path, check["case"])
        elif check["mode"] == "client-e2e" and "url" in check:
            source = urlsplit(check["url"])
            run = urlsplit(check.get("run", ""))
            if (
                source.scheme != "https"
                or source.netloc != "github.com"
                or not re.fullmatch(r"/molecule-dev/mlcl/blob/[a-f0-9]{40}/.+", source.path)
                or run.scheme != "https"
                or run.netloc != "github.com"
                or not re.fullmatch(r"/molecule-dev/mlcl/actions/runs/\d+(?:/job/\d+)?", run.path)
                or not re.fullmatch(r"[a-f0-9]{40}", str(check.get("runtimeCommit", "")))
            ):
                raise ValueError(f"Invalid external client verification URL for {name}")
            if "receipt" in check:
                validate_browser_receipt(name, check, source.path)
        elif check["mode"] != "vendor-live" or "url" not in check:
            raise ValueError(f"A verification case needs a source for {name}")
        if check["mode"] in {"vendor-live", "credential-live"}:
            if "receipt" not in check:
                raise ValueError(f"A live credential check needs a run receipt for {name}")
            validate_credential_receipt(name, check)
        if check["mode"] == "local-live" and "receipt" in check:
            validate_service_receipt(name, check)
        if check["mode"] == "stub-server" and "receipt" in check:
            validate_stub_receipt(name, check)
        if check["mode"] == "contract" and "receipt" in check:
            validate_contract_receipt(name, check)


def evidence_path(name: str, relative: str) -> Path:
    path = (ROOT / relative).resolve()
    if not path.is_relative_to(ROOT) or not path.is_file():
        raise ValueError(f"Missing evidence file for {name}: {relative}")
    return path


def validate_java_test(name: str, path: Path, case: str) -> None:
    """Require Java evidence to name a real test rather than a helper or description."""
    annotated_test = rf"@Test\s+(?:@\w+\([^)]*\)\s+)*(?:public\s+)?void\s+{re.escape(case)}\s*\("
    if not re.search(annotated_test, path.read_text(encoding="utf-8"), re.MULTILINE):
        raise ValueError(f"Missing Java test {case} in {path.relative_to(ROOT)} for {name}")


def validate_contract_receipt(name: str, check: dict) -> None:
    """Require each attached contract result to name a concrete passing source revision."""
    path = evidence_path(name, check["receipt"])
    receipt = load_json(path)
    cases = receipt.get("cases", [])
    if (
        not path.is_relative_to(JAVA / "evidence")
        or receipt.get("schemaVersion") != 1
        or receipt.get("mode") not in {"contract", "stub-server"}
        or receipt.get("result") != "passed"
        or not re.fullmatch(r"[a-f0-9]{40}", str(receipt.get("runtimeCommit", "")))
        or not re.fullmatch(r"[a-f0-9]{40}", str(receipt.get("sourceTree", "")))
        or not isinstance(cases, list)
        or check["case"] not in cases
    ):
        raise ValueError(f"Invalid contract receipt for {name}")


def validate_credential_receipt(name: str, check: dict) -> None:
    """Verify live vendor and configured local credential checks have a successful test and source commit."""
    root = JAVA / "evidence"
    path = (ROOT / check["receipt"]).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        raise ValueError(f"Missing live credential receipt for {name}")
    receipt = load_json(path)
    test_counts = receipt.get("tests", {})
    if (
        receipt.get("schemaVersion") != 1
        or receipt.get("case") != check["case"]
        or receipt.get("mode") != check["mode"]
        or receipt.get("result") != "passed"
        or not re.fullmatch(r"[a-f0-9]{40}", str(receipt.get("runtimeCommit", "")))
        or not isinstance(test_counts.get("passed"), int)
        or test_counts["passed"] < 1
        or test_counts.get("failed") != 0
        or test_counts.get("ignored") != 0
    ):
        raise ValueError(f"Invalid live credential receipt for {name}")
    if "url" in check:
        source = urlsplit(check["url"])
        scaffold = receipt.get("scaffold", {})
        commit = str(scaffold.get("commit", ""))
        if (
            check["mode"] != "vendor-live"
            or not re.fullmatch(r"[a-f0-9]{40}", commit)
            or not re.fullmatch(r"[a-f0-9]{40}", str(scaffold.get("tree", "")))
            or not re.fullmatch(r"[a-f0-9]{40}", str(receipt.get("sourceTree", "")))
            or source.scheme != "https"
            or source.netloc != "github.com"
            or source.path != f"/molecule-dev/mlcl/blob/{commit}/src/lib/java-project.ts"
            or source.query
            or source.fragment
            or scaffold.get("source") != check["url"]
        ):
            raise ValueError(f"Invalid external scaffold live credential source for {name}")


def validate_browser_receipt(name: str, check: dict, source_path: str) -> None:
    """Require both live Chromium journeys and match the exact runtime and CLI sources."""
    path = evidence_path(name, check["receipt"])
    if not path.is_relative_to(JAVA / "evidence"):
        raise ValueError(f"Missing browser receipt for {name}")
    receipt = load_json(path)
    cases = receipt.get("cases", [])
    cli_commit = receipt.get("cliCommit", "")
    artifact = urlsplit(receipt.get("artifact", ""))
    run_path = urlsplit(check["run"]).path.split("/job/", 1)[0]
    expected = {
        "apiServer": "spring-boot",
        "appServer": "vite",
        "framework": "react",
        "mode": "client-e2e",
        "run": check["run"],
        "runtimeCommit": check["runtimeCommit"],
        "schemaVersion": 1,
    }
    cloud_report = "independentCloudReportSha256"
    if (
        receipt.keys() - {cloud_report}
        != expected.keys() | {"archiveSha256", "artifact", "cases", "cliCommit", "playwrightVersion"}
        or any(receipt[key] != value for key, value in expected.items())
        or artifact.scheme != "https"
        or artifact.netloc != "github.com"
        or not re.fullmatch(rf"{re.escape(run_path)}/artifacts/\d+", artifact.path)
        or not re.fullmatch(r"[a-f0-9]{64}", receipt.get("archiveSha256", ""))
        or (cloud_report in receipt and not re.fullmatch(r"[a-f0-9]{64}", receipt[cloud_report]))
        or not re.fullmatch(r"[a-f0-9]{40}", cli_commit)
        or not source_path.startswith(f"/molecule-dev/mlcl/blob/{cli_commit}/")
        or not re.fullmatch(r"\d+\.\d+\.\d+", receipt.get("playwrightVersion", ""))
        or [case.get("database") for case in cases] != ["sqlite", "postgresql"]
    ):
        raise ValueError(f"Invalid browser receipt for {name}")
    reported_personal = any("addressAndTask" in case for case in cases)
    reported_journal = any("encryptedJournal" in case for case in cases)
    reported_factor = any("twoFactor" in case for case in cases)
    reported_social = any("bookmarkAndReaction" in case for case in cases)
    reported_oauth = any("oauthFixture" in case for case in cases)
    reported_renewal = any("sessionRenewal" in case for case in cases)
    for case in cases:
        required = {
            "browser": "chromium",
            "jwtAlgorithm": "RS256" if case["database"] == "sqlite" else "HS256",
            "failed": 0,
            "uncaughtPageErrors": 0,
            "unexpectedApiServerErrors": 0,
            "commentCrud": "passed",
            "authJourney": "passed",
            "realtimePresence": "passed",
        }
        if reported_personal:
            required["addressAndTask"] = "passed"
        if reported_journal:
            required["encryptedJournal"] = "passed"
        if reported_factor:
            required["twoFactor"] = "passed"
        if reported_social:
            required["bookmarkAndReaction"] = "passed"
        if reported_oauth:
            required["oauthFixture"] = "passed"
        if reported_renewal:
            required["sessionRenewal"] = "passed"
        if (
            case.keys() != required.keys() | {"database", "browserVersion", "passed"}
            or any(case[key] != value for key, value in required.items())
            or not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", case.get("browserVersion", ""))
            or type(case.get("passed")) is not int
            or case["passed"] < 1
        ):
            raise ValueError(f"Invalid Chromium case in browser receipt for {name}")


def validate_service_receipt(name: str, check: dict) -> None:
    """Tie an isolated service receipt to the named test and its recorded run."""
    path = evidence_path(name, check["receipt"])
    receipt = load_json(path)
    run = urlsplit(receipt.get("hostedJob", ""))
    cases = (
        case
        for service in receipt.get("services", {}).values()
        for case in service.get("cases", [])
    )
    if (
        not path.is_relative_to(JAVA / "evidence")
        or receipt.get("schemaVersion") != 1
        or receipt.get("mode") != "local-live"
        or not re.fullmatch(r"[a-f0-9]{40}", receipt.get("runtimeCommit", ""))
        or (
            "hostedJob" in receipt
            and (
                run.scheme != "https"
                or run.netloc != "github.com"
                or not re.fullmatch(r"/molecule-dev/molecule/actions/runs/\d+/job/\d+", run.path)
            )
        )
        or not any(
            case.get("result") == "passed"
            and case.get("case") == check["case"]
            and case.get("path") == check["path"]
            for case in cases
        )
    ):
        raise ValueError(f"Invalid service receipt for {name}")
    if "hostedJob" not in receipt:
        validate_local_recheck(name, check["receipt"])
    for relative in receipt.get("localRechecks", []):
        validate_local_recheck(name, relative)


def validate_local_recheck(name: str, relative: str) -> None:
    """Check supplementary local Docker runs without replacing the hosted evidence."""
    path = evidence_path(name, relative)
    receipt = load_json(path)
    cases = [
        case
        for service in receipt.get("services", {}).values()
        for case in service.get("cases", [])
    ]
    if (
        not path.is_relative_to(JAVA / "evidence")
        or receipt.get("schemaVersion") != 1
        or receipt.get("mode") != "local-live"
        or receipt.get("result") != "passed"
        or not re.fullmatch(r"[a-f0-9]{40}", receipt.get("runtimeCommit", ""))
        or not cases
        or receipt.get("tests") != {"passed": len(cases), "failed": 0, "ignored": 0}
    ):
        raise ValueError(f"Invalid local service recheck for {name}")
    for case in cases:
        source = evidence_path(name, case["path"])
        if source.suffix != ".java" or case.get("result") != "passed":
            raise ValueError(f"Invalid local service case for {name}")
        validate_java_test(name, source, case["case"])


def validate_stub_receipt(name: str, check: dict) -> None:
    """Tie a loopback run to its Java case and require passing results for each listed test."""
    path = evidence_path(name, check["receipt"])
    receipt = load_json(path)
    cases = receipt.get("cases", [])
    if (
        not path.is_relative_to(JAVA / "evidence")
        or receipt.get("schemaVersion") != 1
        or receipt.get("mode") != "stub-server"
        or receipt.get("result") != "passed"
        or not re.fullmatch(r"[a-f0-9]{40}", receipt.get("runtimeCommit", ""))
        or not re.fullmatch(r"[a-f0-9]{40}", receipt.get("sourceTree", ""))
        or check["case"] not in cases
        or len(set(cases)) != len(cases)
        or receipt.get("tests") != {"passed": len(cases), "failed": 0, "ignored": 0}
    ):
        raise ValueError(f"Invalid loopback contract receipt for {name}")
    source = evidence_path(name, check["path"])
    for case in cases:
        validate_java_test(name, source, case)


def scorecard(packages: dict) -> str:
    by_group = {}
    modes = Counter()
    for package in packages.values():
        by_group.setdefault(package["group"], Counter())[package["status"]] += 1
        modes.update({check["mode"] for check in package.get("evidence", [])})
    totals = Counter(package["status"] for package in packages.values())
    rows = [
        "# Java API parity",
        "",
        "Generated by `python3 java/scripts/parity.py`. Run it with `--check` to check for drift.",
        "",
        "<!-- prettier-ignore -->",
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
            "<!-- prettier-ignore -->",
            "| Verification mode | Packages with evidence |",
            "| --- | ---: |",
            *(f"| {mode} | {modes[mode]} |" for mode in sorted(MODES)),
            "",
            "Package-level implementation and test references are in [parity.json](parity.json).",
            "",
        ]
    )
    return "\n".join(rows)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="fail if the generated files differ"
    )
    parser.add_argument("--reports", action="store_true", help="require passing Surefire results")
    args = parser.parse_args()
    packages = scan_packages()
    if args.reports:
        passed = set()
        for report in JAVA.glob("*/target/surefire-reports/TEST-*.xml"):
            for test in ET.parse(report).iter("testcase"):
                if not any(test.find(tag) is not None for tag in ("error", "skipped", "failure")):
                    passed.add((test.attrib["classname"],test.attrib["name"].removesuffix("()")))
        for name, port in packages.items():
            if port["status"] != "verified":
                continue
            contracts = [case for case in port["evidence"] if case.get("path", "").endswith(".java")]
            if not contracts:
                parser.error(f"{name} needs a Java contract")
            for case in contracts:
                class_name = case["path"].split("/src/test/java/")[-1][:-5].replace("/", ".")
                if (class_name, case["case"]) not in passed:
                    parser.error(f"{name} has no passing result for {class_name}.{case['case']}")
    # The CLI consumes this list from the exact reactor revision it checks out.
    modules = [
        name for name, entry in packages.items()
        if entry["status"] == "verified" and entry["group"] in {"core", "locales", "utilities", "ai", "middleware"}
    ]
    catalog = JAVA / "spring-boot/src/main/resources/dev/molecule/modules.json"
    outputs = {
        JAVA / "parity.json": subprocess.run(["node_modules/.bin/prettier", "--parser", "json"], cwd=ROOT, text=True, capture_output=True, check=True, input=json.dumps(
            {"schemaVersion": 1, "packages": packages}, indent=2
        )
        ).stdout,
        JAVA / "PARITY.md": scorecard(packages),
        catalog: subprocess.run(
            ["node_modules/.bin/prettier", "--parser", "json"], cwd=ROOT, text=True,
            capture_output=True, check=True, input=json.dumps(modules)
        ).stdout,
    }
    if args.check:
        stale = [
            p.name
            for p, expected in outputs.items()
            if not p.exists() or p.read_text() != expected
        ]
        if stale:
            parser.exit(
                1,
                f"Stale Java API parity files: {', '.join(stale)}. Regenerate without --check.\n",
            )
    else:
        for path, content in outputs.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
    print(f"Java parity inventory covers {len(packages)} Molecule API packages.")


if __name__ == "__main__":
    main()
