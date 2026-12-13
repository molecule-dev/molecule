"""Inventory every Molecule API workspace and render its C# parity scorecard."""

import argparse
import hashlib
import xml.etree.ElementTree as ET
import json
import re
from collections import Counter
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]
CSHARP = ROOT / "csharp"
STATUSES = ("unported", "partial", "verified")
MODES = {"contract", "stub-server", "local-live", "vendor-live", "credential-live", "client-e2e"}


SOURCE_EXTENSIONS = {".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".sql", ".hbs", ".mjml"}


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


def verify_results(packages, trx):
    """Match the exact test class and method against this build's xUnit results."""
    results = ET.parse(trx).findall(".//{*}UnitTestResult")
    passed = {result.attrib["testName"] for result in results if result.attrib["outcome"] == "Passed"}
    for name, package in packages.items():
        for check in package.get("evidence", []):
            case = f"Molecule.Tests.{Path(check['path']).stem}.{check['case']}"
            if not any(test == case or test.startswith(case + "(") for test in passed):
                raise ValueError(f"{name} has no passing result for {case}")
    print(f"Checked evidence against {len(passed)} passing test results.")


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def semver_tuple(value):
    if not isinstance(value, str):
        return None
    match = SEMVER_RE.fullmatch(value)
    return tuple(int(part) for part in match.groups()) if match else None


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
    evidence = load_json(CSHARP / "parity-evidence.json")
    references = load_json(CSHARP / "reference/package.json")["dependencies"]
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
            # An unpublished workspace release can only carry partial evidence.
            # Both versions are fixed and a separate source comparison is required.
            pending = port.get("pendingPublication")
            if pending:
                pending_ws_v = semver_tuple(pending["workspace"])
                ws_v = semver_tuple(manifest["version"])
                if (
                    port["status"] != "partial"
                    or pending_ws_v is None
                    or ws_v is None
                    or pending_ws_v > ws_v
                    or pending["baseline"] == manifest["version"]
                    or references.get(name) != pending["baseline"]
                    or not any(c["case"] == pending["sourceCase"] for c in port["checks"])
                    or not (CSHARP / "reference/workspace-contracts.mjs").is_file()
                ):
                    raise ValueError(f"Stale or invalid publication baseline for {name}")
            elif (
                (pin_v := semver_tuple(references.get(name))) is None
                or (ws_v := semver_tuple(manifest["version"])) is None
                or pin_v > ws_v
            ):
                raise ValueError(f"Pin published {name} to <= {manifest['version']} for comparison")
        packages[name] = {
            "group": relative.parts[2],
            "source": relative.as_posix(),
            "version": manifest["version"],
            "sourceSha256": source_digest(path.parent),
            **({"pendingPublication": port["pendingPublication"]} if port and "pendingPublication" in port else {}),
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


def validate_evidence(name, port):
    if port["status"] not in ("partial", "verified") or not port["checks"] or not port["implementation"]:
        raise ValueError(f"Incomplete evidence for {name}")
    for filename in port["implementation"]:
        path = (ROOT / filename).resolve()
        if not path.is_relative_to(CSHARP) or path.suffix != ".cs" or not path.is_file():
            raise ValueError(f"Invalid C# implementation for {name}")
    for check in port["checks"]:
        path = (ROOT / check["path"]).resolve()
        if not path.is_relative_to(CSHARP / "Molecule.Tests") or path.suffix != ".cs" or check["mode"] not in MODES:
            raise ValueError(f"Invalid C# test for {name}")
        case = re.escape(check["case"])
        if not re.search(r"\[(?:Fact|Theory)\]\s+public (?:async )?(?:void|Task) " + case + r"\(", path.read_text()):
            raise ValueError(f"Missing test {case} for {name}")


def scorecard(packages: dict) -> str:
    by_group = {}
    modes = Counter()
    for package in packages.values():
        by_group.setdefault(package["group"], Counter())[package["status"]] += 1
        modes.update({check["mode"] for check in package.get("evidence", [])})
    totals = Counter(package["status"] for package in packages.values())
    rows = [
        "# C# API parity",
        "",
        "Generated by `python3 csharp/scripts/parity.py`. Run it with `--check` to check for drift.",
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
            *[f"- `{name}` {p['version']} awaits npm comparison. The published baseline is {p['pendingPublication']['baseline']}." for name,p in packages.items() if "pendingPublication" in p],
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
    parser.add_argument("--results", type=Path, help="check the current dotnet test TRX receipt")
    args = parser.parse_args()
    packages = scan_packages()
    if args.results:
        verify_results(packages, args.results)
    outputs = {
        CSHARP / "parity.json": json.dumps(
            {"schemaVersion": 1, "packages": packages}, indent=2
        )
        + "\n",
        CSHARP / "PARITY.md": scorecard(packages),
    }
    manifest = CSHARP / "parity.json"
    prettier = CSHARP / "reference/node_modules/.bin/prettier"
    if not prettier.exists():
        prettier = ROOT / "node_modules/.bin/prettier"
    outputs[manifest] = subprocess.run(
        [prettier, "--no-config", "--parser", "json", "--print-width", "100"],
        input=outputs[manifest], text=True, capture_output=True, check=True
    ).stdout
    if args.check:
        stale = [
            p.name
            for p, expected in outputs.items()
            if not p.exists() or p.read_text() != expected
        ]
        if stale:
            parser.exit(
                1,
                f"Stale C# API parity files: {', '.join(stale)}. Regenerate without --check.\n",
            )
    else:
        for path, content in outputs.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
    print(f"C# parity inventory covers {len(packages)} Molecule API packages.")


if __name__ == "__main__":
    main()
