"""Generate the frontend inventory and reconcile evidence against Flutter's JSON reporter."""
import argparse
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parent


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def passing_cases(directory, browser=False):
    passed = set()
    for report in directory.glob("*.jsonl"):
        suites, tests = {}, {}
        event = {}
        for line in report.read_text().splitlines():
            event = json.loads(line)
            if event["type"] == "suite":
                suite = event["suite"]
                suites[suite["id"]] = Path(suite["path"]).resolve().relative_to(HERE).as_posix()
                path = suites[suite["id"]]
                expected = "chrome" if browser and not path.endswith("_chromium.dart") else "vm"
                if suite["platform"] != expected:
                    raise ValueError(f"{path}: expected {expected} in {report}")
            elif event["type"] == "testStart":
                test = event["test"]
                tests[test["id"]] = (suites[test["suiteID"]], test["name"])
            elif event["type"] == "testDone" and not event["hidden"] and not event["skipped"] and event["result"] == "success":
                passed.add(tests[event["testID"]])
        if event.get("type") != "done" or event.get("success") is not True:
            raise ValueError(f"Incomplete or failed run: {report}")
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


def validate_cases(name, cases, passed, suffixes):
    for test in cases:
        key = (test["path"], test["case"])
        target = (HERE / key[0]).resolve()
        if (not target.is_relative_to(HERE / "packages")
                or "test" not in target.relative_to(HERE / "packages").parts
                or not target.name.endswith(suffixes)
                or not target.is_file() or not key[1].strip()
                or key[1].startswith("loading ")):
            raise ValueError(key)
        if passed is not None and key not in passed:
            raise ValueError(f"{name}: no passing result for {key}")


def inventory(passed, browser_passed):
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
                for path in claim["implementation"]:
                    target = (HERE / path).resolve()
                    if not target.is_relative_to(HERE / "packages") or not target.is_file() or "lib" not in target.parts:
                        raise ValueError(f"{name}: missing implementation {path}")
                if not claim.get("evidence") or claim.get("sourceSha256") != entry["sourceSha256"]:
                    raise ValueError(f"{name}: missing or outdated evidence")
                validate_cases(name, claim["evidence"], passed, ("_test.dart",))
                if "browserEvidence" in claim:
                    cases = claim["browserEvidence"]
                    if not cases:
                        raise ValueError(f"{name}: empty browser evidence")
                    validate_cases(name, cases, browser_passed,
                                   ("_chrome.dart", "_chromium.dart", "_test.dart"))
                    entry["browserEvidence"] = cases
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
    parser.add_argument("--browser-reports", type=Path)
    args = parser.parse_args()
    result = inventory(
        passing_cases(args.reports) if args.reports else None,
        passing_cases(args.browser_reports, browser=True) if args.browser_reports else None,
    )
    path = HERE / "parity.json"
    if args.check:
        if result != load(path):
            raise SystemExit("Stale flutter/parity.json. Run python3 flutter/scripts/parity.py")
    else:
        path.write_text(json.dumps(result, indent=2) + "\n")
    print(len(result["packages"]), "frontend packages")
