"""Inventory npm workspaces and verify evidence against fresh PHPUnit results."""
import argparse
import json
import re
import subprocess
import xml.etree.ElementTree as ET
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

PHP = Path(__file__).resolve().parents[1]
ROOT = PHP.parent
SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")


def semver_tuple(value):
    if not isinstance(value, str):
        return None
    match = SEMVER_RE.fullmatch(value)
    return tuple(int(part) for part in match.groups()) if match else None


def load(path):
    return json.loads(path.read_text())


def inventory():
    packages = {}
    paths = {path for pattern in load(ROOT / "package.json")["workspaces"]
             if pattern.startswith("packages/api/")
             for path in ROOT.glob(f"{pattern}/package.json")}
    for path in sorted(paths):
        source = path.parent.relative_to(ROOT)
        manifest = load(path)
        name = manifest["name"]
        if not name.startswith("@molecule/api-") or name in packages:
            raise ValueError(f"Invalid or duplicate workspace {path}")
        digest = sha256()
        for file in sorted(path.parent.rglob("*")):
            relative = file.relative_to(path.parent)
            if (file.is_file() and relative.parts[0] in ("src", "package.json")
                    and "node_modules" not in relative.parts):
                digest.update(str(relative).encode() + b"\0" + sha256(file.read_bytes()).digest())
        packages[name] = dict(group=source.parts[2], source=str(source),
                              version=manifest["version"], digest=digest.hexdigest(),
                              dependencies=sorted({key for field in ("dependencies", "peerDependencies", "optionalDependencies")
                                                   for key in manifest.get(field, {}) if key.startswith("@molecule/api-")}),
                              status="unported")
    if not packages:
        raise ValueError("No API packages discovered")
    return dict(sorted(packages.items()))


def passed_cases():
    with TemporaryDirectory() as directory:
        report = Path(directory) / "results.xml"
        subprocess.run(["vendor/bin/phpunit", "--log-junit", str(report)], cwd=PHP, check=True)
        return {(Path(test.attrib["file"]).resolve(), test.attrib["name"])
                for test in ET.parse(report).iter("testcase")
                if not list(test) and int(test.attrib["assertions"]) > 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--skip-tests", action="store_true")
    args = parser.parse_args()
    if args.check and args.skip_tests:
        parser.error("--skip-tests cannot be combined with --check")
    packages = inventory()
    evidence = load(PHP / "parity-evidence.json")
    references = [load(PHP / group / "published/package-lock.json")["packages"]
                  for group in ("tests", "integration")]
    for name in evidence:
        version = packages[name]["version"]
        ws_v = semver_tuple(version)
        if not any(
            (pin := lock[""]["dependencies"].get(name))
            and (pin_v := semver_tuple(pin)) is not None
            and ws_v is not None
            and pin_v <= ws_v
            and lock.get("node_modules/" + name, {}).get("version") == pin
            for lock in references
        ):
            raise ValueError(f"Missing exact npm reference <= {version} for {name}")
    passed = None if args.skip_tests else (passed_cases() if evidence else set())
    for name, port in evidence.items():
        if not port["implementation"] or not port["checks"]:
            raise ValueError(f"Missing evidence for {name}")
        for relative in port["implementation"]:
            path = (ROOT / relative).resolve()
            if not path.is_file() or not any(path.is_relative_to(PHP / base) for base in ("src", "packages")) or path.suffix != ".php":
                raise ValueError(f"Invalid implementation {path}")
        for check in port["checks"]:
            test = (ROOT / check["path"]).resolve()
            if not test.is_relative_to(PHP / "tests") or not test.is_file():
                raise ValueError(f"Invalid PHPUnit test path for {name}: {check}")
            if passed is not None and (test, check["case"]) not in passed:
                raise ValueError(f"No passing PHPUnit evidence for {name}: {check}")
        packages[name].update(status="verified", implementation=port["implementation"], evidence=port["checks"])
    required = load(PHP / "composer.json")["require"]
    for manifest_path in (PHP / "packages").glob("*/composer.json"):
        package = load(manifest_path)
        name = "molecule/api-" + manifest_path.parent.name
        if package["name"] != name or name not in required or "@" + name not in packages:
            raise ValueError(f"Unregistered Composer package {manifest_path}")
        packages["@" + name]["composer"] = name
    target = PHP / "parity.json"
    manifest = dict(schemaVersion=1, packages=packages)
    if args.check:
        if manifest != load(target):
            raise SystemExit("PHP parity drift. Run python3 php/scripts/parity.py")
    else:
        target.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
    print(f"{len(evidence)}/{len(packages)} verified")


if __name__ == "__main__":
    main()
