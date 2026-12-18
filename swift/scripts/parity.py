"""Generate the frontend inventory and reconcile evidence against SwiftPM XCTest results."""
import argparse
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parent


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def passing_cases(report):
    import re

    log = report.read_text()
    if "Test Suite 'All tests' passed" not in log or "Test Suite 'All tests' failed" in log:
        raise ValueError("Incomplete or failed XCTest run")
    return set(re.findall(r"^Test Case '([A-Za-z0-9_]+)\.(\w+)' passed ", log, re.M))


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


def inventory(passed):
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
                    if not target.is_relative_to(HERE / "Sources") or not target.is_file() or target.suffix != ".swift":
                        raise ValueError(f"{name}: missing implementation {path}")
                if not claim["evidence"] or claim["sourceSha256"] != entry["sourceSha256"]:
                    raise ValueError(f"{name}: missing or outdated evidence")
                for test in claim["evidence"]:
                    key = (test["suite"], test["case"])
                    path = (HERE / test["path"]).resolve()
                    if not path.is_relative_to(HERE / "Tests") or path.suffix != ".swift" or not path.is_file() or f"func {key[1]}(" not in path.read_text() or f"class {key[0]}:" not in path.read_text():
                        raise ValueError(key)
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
    args = parser.parse_args()
    result = inventory(passing_cases(args.reports) if args.reports else None)
    path = HERE / "parity.json"
    if args.check:
        if result != load(path):
            raise SystemExit("Stale swift/parity.json. Run python3 swift/scripts/parity.py")
    else:
        path.write_text(json.dumps(result, indent=2) + "\n")
    print(len(result["packages"]), "frontend packages")
