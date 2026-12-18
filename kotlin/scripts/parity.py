"""Generate the frontend inventory and reconcile evidence against Gradle's JUnit XML reports."""
import xml.etree.ElementTree as ET
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parent
SOURCE_ROOTS = (
    HERE / "src/commonMain/kotlin",
    HERE / "src/jvmMain/kotlin",
    HERE / "src/wasmJsMain/kotlin",
    HERE / "android/src/androidMain/kotlin",
)


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def passing_cases(directory, web=False):
    passed = set()
    for report in directory.glob("TEST-*.xml"):
        suite = ET.parse(report).getroot()
        if suite.tag != "testsuite" or int(suite.attrib["errors"]) or int(suite.attrib["failures"]):
            raise ValueError(f"Failed run: {report}")
        cases = suite.findall("testcase")
        if len(cases) != int(suite.attrib["tests"]):
            raise ValueError(f"Incomplete run: {report}")
        for case in cases:
            if not any(case.find(tag) is not None for tag in ("skipped", "failure", "error")):
                name = case.attrib["name"]
                if web:
                    match = re.fullmatch(r"(.+)\[wasmJs, browser, Chrome(?:Headless)?[^\]]+\]", name)
                    if match:
                        passed.add((case.attrib["classname"], match[1], "wasmJs"))
                elif name.endswith("[jvm]") or "[" not in name:
                    passed.add((case.attrib["classname"], name.removesuffix("[jvm]")))
    if not passed:
        raise ValueError(f"No passing tests in {directory}")
    return passed


def digest(package):
    h = hashlib.sha256()
    for path in sorted([package / "package.json", *(package / "src").rglob("*")]):
        rel = path.relative_to(package)
        if not path.is_file() or any(part in ("node_modules", ".svelte-kit", "dist", "__pycache__") for part in rel.parts):
            continue
        h.update(rel.as_posix().encode() + b"\0")
        if path.name == "package.json":
            manifest = json.loads(path.read_text(encoding="utf-8"))
            manifest.pop("version", None)
            manifest.pop("devDependencies", None)
            for field in ("dependencies", "peerDependencies", "optionalDependencies"):
                if isinstance(manifest.get(field), dict):
                    manifest[field] = {
                        k: ("*" if k.startswith("@molecule/") else v)
                        for k, v in sorted(manifest[field].items())
                    }
            raw = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode("utf-8")
        else:
            raw = path.read_bytes()
        h.update(hashlib.sha256(raw).digest())
    return h.hexdigest()


def inventory(passed, check):
    claims = load(HERE / "parity-evidence.json")
    packages = {}
    for pattern in load(ROOT / "package.json")["workspaces"]:
        if not pattern.startswith("packages/app/"):
            continue
        for manifest in ROOT.glob(pattern + "/package.json"):
            data = load(manifest)
            name = data["name"]
            if not name.startswith("@molecule/app-") or name in packages:
                raise ValueError(f"Unexpected or duplicate name {name}")
            source = manifest.parent.relative_to(ROOT)
            entry = dict(group=source.parts[2], source=source.as_posix(),
                         sourceSha256=digest(manifest.parent), version=data["version"],
                         status="unported")
            if name in claims:
                claim = claims.pop(name)
                if claim["status"] not in ("partial", "verified") or not claim["implementation"]:
                    raise ValueError(name)
                if len(set(claim["implementation"])) != len(claim["implementation"]):
                    raise ValueError(f"{name}: duplicate implementation")
                for path in claim["implementation"]:
                    target = (HERE / path).resolve()
                    if (target.suffix != ".kt" or not target.is_file()
                            or not any(target.is_relative_to(root) for root in SOURCE_ROOTS)):
                        raise ValueError(f"{name}: missing implementation {path}")
                if claim["status"] == "verified":
                    if check and passed is None:
                        raise ValueError("Verified packages require --reports build/test-results/jvmTest")
                    if not claim["evidence"] or claim["sourceSha256"] != entry["sourceSha256"]:
                        raise ValueError(f"{name}: missing or outdated evidence")
                seen = set()
                for test in claim.get("evidence", []):
                    key = (test["class"], test["case"])
                    if not key[0].startswith("dev.molecule.") or not key[1]:
                        raise ValueError(key)
                    if "target" in test:
                        if test["target"] != "wasmJs":
                            raise ValueError(f"{name}: unknown evidence target")
                        key += ("wasmJs",)
                    if key in seen:
                        raise ValueError(f"{name}: duplicate evidence {key}")
                    seen.add(key)
                    if passed is not None and key not in passed:
                        raise ValueError(f"{name}: no passing result for {key}")
                entry.update(status=claim["status"], implementation=claim["implementation"],
                             evidence=claim.get("evidence", []))
            packages[name] = entry
    if claims or not packages:
        raise ValueError(f"Inventory mismatch: {list(claims)}")
    return {"schemaVersion": 1, "packages": dict(sorted(packages.items()))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--reports", type=Path)
    parser.add_argument("--web-reports", type=Path)
    args = parser.parse_args()
    reports = args.reports or (HERE / "build/test-results/jvmTest" if args.check else None)
    passed = passing_cases(reports) if reports else None
    if passed is not None:
        web = args.web_reports or reports.parent / "wasmJsBrowserTest"
        if args.web_reports or web.exists():
            passed.update(passing_cases(web, web=True))
    result = inventory(passed, args.check)
    path = HERE / "parity.json"
    if args.check:
        # Run the resource checks from the same inventory gate in CI and locally.
        for script in sorted((HERE / "scripts").glob("sync-*.mjs")):
            subprocess.run(["node", str(script), "--check"], cwd=HERE, check=True)
        if args.reports:
            subprocess.run(["node", "scripts/check-wasm.mjs", "--check"], cwd=HERE, check=True)
        if result != load(path):
            raise SystemExit("Stale kotlin/parity.json. Run python3 kotlin/scripts/parity.py")
    else:
        path.write_text(json.dumps(result, indent=2) + "\n")
    print(len(result["packages"]), "frontend packages")
