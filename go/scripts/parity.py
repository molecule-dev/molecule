"""Generate the Go parity inventory from the same API workspaces as npm."""

import argparse
import hashlib
import json
import re
from functools import lru_cache
from pathlib import Path

from browser_evidence import verify_receipt as verify_browser_receipt

ROOT = Path(__file__).resolve().parents[2]
GO = ROOT / "go"
MODES = {"contract", "local-live", "vendor-live", "stub-server", "client-e2e", "browser-e2e"}
RECEIPT_MODES = {"local-live", "vendor-live", "browser-e2e"}
SUPPORTED_RECEIPT_MODES = RECEIPT_MODES | {"stub-server"}
SOURCE_EXTENSIONS = {".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".sql", ".hbs", ".mjml"}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def existing_file(path):
    if not isinstance(path, str) or not path or Path(path).is_absolute():
        return False
    target = (ROOT / path).resolve()
    return target.is_relative_to(ROOT) and target.is_file()


@lru_cache(maxsize=None)
def live_receipt(path):
    if not existing_file(path):
        raise ValueError(f"{path}: missing verification receipt")
    target = (ROOT / path).resolve()
    if target.parent != GO / "evidence" or target.suffix != ".json":
        raise ValueError(f"{path}: evidence receipts must be JSON files under go/evidence")
    data = read_json(target)
    if not isinstance(data, dict) or data.get("schemaVersion") != 1:
        raise ValueError(f"{path}: invalid receipt schema")
    if data.get("mode") not in SUPPORTED_RECEIPT_MODES:
        raise ValueError(f"{path}: invalid receipt verification mode")
    if not isinstance(data.get("revision"), str) or not re.fullmatch(r"[a-f0-9]{40}", data["revision"]):
        raise ValueError(f"{path}: receipt requires an immutable Git revision")
    if not isinstance(data.get("checks"), list) or not data["checks"]:
        raise ValueError(f"{path}: receipt has no named outcomes")
    if data["mode"] == "browser-e2e":
        verify_browser_receipt(data)
    return data


def verify_receipt(name, check):
    path = check.get("receipt")
    if not isinstance(path, str):
        raise ValueError(f"{name}: missing receipt path")
    receipt = live_receipt(path)
    if receipt["mode"] != check["mode"]:
        raise ValueError(f"{name}: receipt mode does not match the cited check")
    field = "url" if "url" in check else "path"
    if not any(
        isinstance(case, dict)
        and case.get("case") == check["case"]
        and case.get(field) == check.get(field)
        and case.get("status") == "passed"
        for case in receipt["checks"]
    ):
        raise ValueError(f"{name}: {check['case']} is absent from {path} or did not pass")
    return receipt


def verify_test_path(name, check):
    if not existing_file(check.get("path")):
        raise ValueError(f"{name}: missing test file")
    path = ROOT / check["path"]
    if path.suffix == ".go":
        test = check["case"].split("/", 1)[0]
        if not path.name.endswith("_test.go") or not re.search(
            rf"^func {re.escape(test)}\(t \*testing\.T\)", path.read_text(encoding="utf-8"), re.MULTILINE
        ):
            raise ValueError(f"{name}: {check['case']} is absent from {check['path']}")


def vendor_blockers(name, record):
    entries = record.get("vendorBlockers", [])
    if not isinstance(entries, list) or entries and record["status"] != "partial":
        raise ValueError(f"{name}: unresolved vendor checks require partial status")
    blockers = []
    seen = set()
    for check in entries:
        if not isinstance(check, dict) or any(not isinstance(check.get(field), str) or not check[field] for field in ("path", "case", "receipt")):
            raise ValueError(f"{name}: invalid unresolved vendor check")
        verify_test_path(name, check)
        identity = (check["path"], check["case"])
        if identity in seen:
            raise ValueError(f"{name}: duplicate unresolved vendor check {check['case']}")
        seen.add(identity)
        receipt = live_receipt(check["receipt"])
        observation = next((
            case for case in receipt["checks"] if isinstance(case, dict)
            and case.get("path") == check["path"] and case.get("case") == check["case"]
            and case.get("status") == "blocked"
        ), None)
        if receipt["mode"] != "vendor-live" or observation is None:
            raise ValueError(f"{name}: {check['case']} requires an actual blocked vendor outcome")
        result = {field: check[field] for field in ("path", "case", "receipt")}
        http = observation.get("httpStatus")
        code = observation.get("errorCode")
        if type(http) is int and 400 <= http <= 599:
            result["httpStatus"] = http
        if isinstance(code, str) and re.fullmatch(r"[A-Z0-9_]{1,48}", code):
            result["errorCode"] = code
        if "httpStatus" not in result and "errorCode" not in result:
            raise ValueError(f"{name}: {check['case']} lacks a safe vendor status code")
        blockers.append(result)
    return blockers


def package_evidence(name, record):
    if not isinstance(record, dict) or record.get("status") not in ("partial", "verified"):
        raise ValueError(f"{name}: expected partial or verified status")
    implementation = record.get("implementation")
    if not isinstance(implementation, list) or not implementation or not all(
        existing_file(path) for path in implementation
    ):
        raise ValueError(f"{name}: missing implementation files")
    checks = record.get("checks")
    if not isinstance(checks, list) or not checks:
        raise ValueError(f"{name}: missing test cases")
    for check in checks:
        if (
            not isinstance(check, dict)
            or check.get("mode") not in MODES
            or not isinstance(check.get("case"), str)
            or not check["case"].strip()
        ):
            raise ValueError(f"{name}: invalid test case or verification mode")
        receipt = (
            verify_receipt(name, check)
            if check["mode"] in RECEIPT_MODES or "receipt" in check
            else None
        )
        if "url" in check:
            url = check["url"]
            if check["mode"] not in {"client-e2e", "browser-e2e"} or "path" in check or not isinstance(url, str) or not re.fullmatch(
                r"https://github\.com/molecule-dev/mlcl/blob/[0-9a-f]{40}/scripts/verify-go-backend\.mjs",
                url,
            ):
                raise ValueError(f"{name}: invalid published client test reference")
            if check["mode"] == "browser-e2e" and (
                receipt is None or receipt.get("repository") != "molecule-dev/mlcl" or receipt["revision"] != url.split("/")[6]
            ):
                raise ValueError(f"{name}: browser evidence must name a receipt matching the MLCL commit")
            continue
        if check["mode"] == "browser-e2e":
            raise ValueError(f"{name}: browser evidence must link to the published MLCL verifier")
        verify_test_path(name, check)
    return record["status"], checks, implementation, vendor_blockers(name, record)


def source_digest(package):
    source = package / "src"
    fingerprint = hashlib.sha256()
    for path in sorted(source.rglob("*")):
        relative = path.relative_to(source)
        if (
            not path.is_file()
            or path.suffix not in SOURCE_EXTENSIONS
            or "__tests__" in relative.parts
            or path.stem.endswith((".test", ".spec"))
        ):
            continue
        fingerprint.update(relative.as_posix().encode("utf-8") + b"\0")
        fingerprint.update(hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).digest())
    return fingerprint.hexdigest()


def inventory():
    evidence = read_json(GO / "parity-evidence.json")
    if not isinstance(evidence, dict):
        raise ValueError("Expected parity evidence keyed by package name")
    paths = {
        path
        for pattern in read_json(ROOT / "package.json")["workspaces"]
        if pattern.startswith("packages/api/")
        for path in ROOT.glob(f"{pattern}/package.json")
    }
    if not paths:
        raise ValueError("No API package manifests found")

    packages = {}
    for path in sorted(paths):
        source = path.parent.relative_to(ROOT)
        manifest = read_json(path)
        name = manifest["name"]
        if not name.startswith("@molecule/api-") or name in packages:
            raise ValueError(f"Invalid or duplicate API package {name} in {source}")
        dependencies = {
            dependency
            for field in ("dependencies", "optionalDependencies", "peerDependencies")
            for dependency in manifest.get(field, {})
            if dependency.startswith("@molecule/api-")
        }
        status, checks, implementation, blockers = (
            package_evidence(name, evidence[name]) if name in evidence else ("unported", [], [], [])
        )
        packages[name] = {
            "group": source.parts[2],
            "source": source.as_posix(),
            "sourceSha256": source_digest(path.parent),
            "version": manifest["version"],
            "dependencies": sorted(dependencies),
            "status": status,
            "evidence": checks,
            "implementation": implementation,
        }
        if blockers:
            packages[name]["vendorBlockers"] = blockers
    unknown = evidence.keys() - packages.keys()
    if unknown:
        raise ValueError(f"Evidence for unknown packages: {', '.join(sorted(unknown))}")
    return {"schemaVersion": 1, "packages": dict(sorted(packages.items()))}


def scorecard(packages):
    groups = {}
    for entry in packages.values():
        groups.setdefault(entry["group"], []).append(entry)
    lines = [
        "# Go API parity",
        "",
        "Run `python3 go/scripts/parity.py` from the repository root to regenerate this scorecard "
        "and `go/parity.json`. CI runs the same command with `--check`.",
        "",
        "Each inventory entry records a SHA-256 digest of the package's source files. "
        "Source changes appear in the inventory independently of the package version.",
        "",
        "<!-- prettier-ignore -->",
        "| API package group | Total | Verified | Partial | Unported |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for label, entries in [*sorted(groups.items()), ("**All packages**", packages.values())]:
        counts = [sum(e["status"] == status for e in entries) for status in ("verified", "partial", "unported")]
        lines.append("| " + " | ".join(map(str, (label, len(entries), *counts))) + " |")
    lines.extend([
        "",
        "Evidence modes count packages and may overlap.",
        "",
        "<!-- prettier-ignore -->",
        "| Verification mode | Packages with evidence |",
        "| --- | ---: |",
        *(
            f"| {mode} | {sum(any(check['mode'] == mode for check in entry['evidence']) for entry in packages.values())} |"
            for mode in sorted(MODES)
        ),
        "",
        "Every row in [the inventory](parity.json) comes from an API package in the root npm "
        "workspaces. Packages start as unported. Add implementation files, named test cases and "
        "verification modes to [the evidence file](parity-evidence.json) as contracts pass. Use "
        "partial for a subset of a public contract and verified for its complete contract.",
        "",
    ])
    blocked = [(name, check) for name, entry in packages.items() for check in entry.get("vendorBlockers", [])]
    if blocked:
        lines.extend([
            "## Open vendor checks",
            "",
            "The listed requests reached their configured vendors and returned a refusal. The packages remain Partial.",
            "",
            "<!-- prettier-ignore -->",
            "| API package | Check | Vendor response | Receipt |",
            "| --- | --- | --- | --- |",
        ])
        for name, check in blocked:
            status = f"HTTP {check['httpStatus']}" if "httpStatus" in check else check["errorCode"]
            relative = check["receipt"].removeprefix("go/")
            lines.append(f"| `{name}` | `{check['case']}` | `{status}` | [JSON]({relative}) |")
        lines.append("")
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail if generated files have drifted")
    args = parser.parse_args()
    data = inventory()
    files = {
        "parity.json": json.dumps(data, ensure_ascii=False, indent=2) + "\n",
        "PARITY.md": scorecard(data["packages"]),
    }
    stale = []
    for name, content in files.items():
        path = GO / name
        if args.check:
            if not path.is_file() or path.read_bytes() != content.encode("utf-8"):
                stale.append(name)
        else:
            path.write_bytes(content.encode("utf-8"))
    if stale:
        raise SystemExit(f"Stale {', '.join(stale)}. Run python3 go/scripts/parity.py")
    print(f"Checked {len(data['packages'])} API packages.")


if __name__ == "__main__":
    main()
