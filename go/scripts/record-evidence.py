"""Run named Go verification cases and record only structured test outcomes."""

import argparse
import json
import re
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MODULE = "github.com/molecule-dev/molecule/go"
MODES = ("local-live", "vendor-live", "stub-server")
STATUS = {"pass": "passed", "fail": "failed", "skip": "skipped"}
TEST_NAME = re.compile(r"Test[A-Za-z0-9_]+(?:/[A-Za-z0-9_.-]+)*")


def named_checks(root, mode):
    inventory = json.loads((root / "parity-evidence.json").read_text(encoding="utf-8"))
    checks = {}
    for record in inventory.values():
        for check in record["checks"]:
            if check["mode"] != mode or not check.get("path", "").endswith("_test.go"):
                continue
            path, case = Path(check["path"]), check["case"]
            directory = path.parent.relative_to("go")
            if not TEST_NAME.fullmatch(case) or not (root / path.relative_to("go")).is_file():
                raise ValueError(f"Invalid test reference {path} {case}")
            package = f"{MODULE}/{directory.as_posix()}" if directory.parts else MODULE
            key = (package, case)
            if key in checks and checks[key] != path.as_posix():
                raise ValueError(f"Duplicate test reference {package} {case}")
            checks[key] = path.as_posix()
    return checks


def extra_check(root, reference):
    source, separator, case = reference.partition(":")
    path = Path(source)
    if not separator or not TEST_NAME.fullmatch(case) or not path.name.endswith("_test.go") or not path.is_relative_to("go"):
        raise ValueError("Expected a repository-relative Go test file and a named case")
    file = (root / path.relative_to("go")).resolve()
    if not file.is_relative_to(root) or not file.is_file():
        raise ValueError("The test file is absent from the source archive")
    package = MODULE
    directory = file.parent.relative_to(root)
    if directory.parts:
        package += "/" + directory.as_posix()
    return (package, case), path.as_posix()


def run_checks(root, checks):
    packages = sorted({"." + package.removeprefix(MODULE) for package, _ in checks})
    names = sorted({name.split("/", 1)[0] for _, name in checks})
    selector = "^(" + "|".join(re.escape(name) for name in names) + ")$"
    if len(checks) == 1:
        (_, case), = checks
        selector = "/".join(f"^{re.escape(part)}$" for part in case.split("/"))
    command = ["go", "test", "-race", "-count=1", "-json", "-timeout=8m", "-run", selector, *packages]
    results = {}
    with subprocess.Popen(command, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as test:
        for line in test.stdout:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            action = event.get("Action")
            key = (event.get("Package"), event.get("Test"))
            if key in checks and action in STATUS:
                results[key] = STATUS[action]
        code = test.wait()
    return code, results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=MODES, required=True)
    parser.add_argument("--revision", default="HEAD", help="Git revision to test")
    parser.add_argument("--case", action="append", help="run only this exact test name, repeat to select multiple cases")
    parser.add_argument("--test", action="append", help="record an extra test as go/path/file_test.go:TestName")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    revision = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", args.revision + "^{commit}"], cwd=ROOT, text=True
    ).strip()
    with tempfile.TemporaryDirectory(prefix="go-parity-evidence-") as temporary:
        archive = Path(temporary) / "source.tar"
        subprocess.run(["git", "archive", "--output", str(archive), revision, "go"], cwd=ROOT, check=True)
        subprocess.run(["tar", "-xf", str(archive), "-C", temporary], check=True)
        go_root = Path(temporary) / "go"
        checks = named_checks(go_root, args.mode)
        if args.test:
            checks.update(dict(extra_check(go_root, ref) for ref in args.test))
        if args.case:
            selected = set(args.case)
            checks = {key: path for key, path in checks.items() if key[1] in selected}
            if selected != {name for _, name in checks}:
                raise SystemExit("Some case names are absent from this revision's evidence inventory.")
        if not checks:
            raise SystemExit("No named verification cases found.")
        code, results = run_checks(go_root, checks)
    cases = [
        {"path": path, "case": name, "status": results.get((package, name), "missing")}
        for (package, name), path in sorted(checks.items())
    ]
    receipt = {
        "schemaVersion": 1,
        "repository": "molecule-dev/molecule",
        "revision": revision,
        "mode": args.mode,
        "recordedAt": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "exitCode": code,
        "checks": cases,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    for status in ("passed", "failed", "skipped", "missing"):
        print(f"{status}: {sum(case['status'] == status for case in cases)}")
    if code or any(case["status"] != "passed" for case in cases):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
