"""Compare stack groups and frame parsing with the original TypeScript utility."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from molecule_api.stack_fingerprint import (
    fingerprint_error,
    group_errors,
    normalize_frame,
    parse_stack_frames,
)


def test_stack_groups_keep_first_sample_and_apply_path_normalizers():
    first = {
        "type": "TypeError",
        "stack": "TypeError: one\n at Object.load (/tmp/a/src/file.js:9:2)",
    }
    second = {
        "type": "TypeError",
        "stack": "TypeError: two\n at Module.load (/tmp/b/src/file.js:7:6)",
    }
    other = {"type": "RangeError", "message": "café"}
    groups = group_errors([other, first, second])
    assert [group["count"] for group in groups] == [2, 1]
    assert groups[0]["sampleError"] is first
    assert groups[0]["fingerprint"] == fingerprint_error(second)
    options = {"pathNormalizers": [lambda path: path.removeprefix("src/")]}
    assert normalize_frame(parse_stack_frames(first["stack"])[0], options) == {
        "function": "load",
        "file": "file.js",
    }


def test_stack_groups_match_typescript_utility():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/utilities/stack-fingerprint/src"
    )
    if node is None or not source.is_dir():
        pytest.skip(
            "Node and the TypeScript stack helper are required for interoperability"
        )

    traces = [
        (
            "Error: Failed\r\n    at Object.read [as get] (file:///work/src/item.abc123.js:1:2)\r\n"
            "    at node:internal/values:51:9\r\n"
            "    at async load (C:\\repo\\node_modules\\@org\\lib@1.0.0\\dist\\load.js:263:1)\r\n"
            "    at <anonymous>"
        ),
        (
            "get@https://example.test/js/read.js?t=123:3:4\n"
            "@https://example.test/js/anonymous.js:7:9\n"
            "doEval@https://example.test/main.js line 1 > eval:1:1\n"
            "unknown frame detail"
        ),
        (
            "Error: Failed\n    at eval (eval at outer (file.js:1:1), <anonymous>:1:1)\n"
            "    at Object.<anonymous> (/var/folders/foo/bar/T/app/main-defabc.js:3:4)\n"
            "    at check (native)"
        ),
        None,
    ]
    errors = [{"type": "Error", "message": "café", "stack": stack} for stack in traces]
    errors.extend((errors[0], errors[3]))
    options = [
        {},
        {"topFrames": 1, "includeType": False, "includeMessage": True},
        {"topFrames": 0},
    ]
    script = """
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('./') && specifier.endsWith('.js')) {
    specifier = specifier.replace(/\\.js$/, '.ts');
  }
  return next(specifier, context);
}});
const source = process.argv[1];
const { parseStackFrames } = await import(`${source}/parseStackFrames.ts`);
const { fingerprintError } = await import(`${source}/fingerprintError.ts`);
const { groupErrors } = await import(`${source}/groupErrors.ts`);
const { normalizeFrame } = await import(`${source}/normalizeFrame.ts`);
const { readFileSync } = await import('node:fs');
const { traces, errors, options } = JSON.parse(readFileSync(0, 'utf8'));
const frames = traces.map(parseStackFrames);
console.log(JSON.stringify({
  frames,
  normalized: frames.map(stack => stack.map(frame => normalizeFrame(frame))),
  fingerprints: options.map(option => errors.map(error => fingerprintError(error, option))),
  groups: groupErrors(errors),
}));
"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri()],
        input=json.dumps({"traces": traces, "errors": errors, "options": options}),
        text=True,
        capture_output=True,
        check=True,
        timeout=10,
    )
    frames = [parse_stack_frames(stack) for stack in traces]
    assert {
        "frames": frames,
        "normalized": [[normalize_frame(frame) for frame in stack] for stack in frames],
        "fingerprints": [
            [fingerprint_error(error, option) for error in errors] for option in options
        ],
        "groups": group_errors(errors),
    } == json.loads(result.stdout)
