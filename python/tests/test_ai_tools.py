"""Check AI tool inputs and edit summaries against shared public behavior."""

import json
import random
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from molecule_api.ai_tools import diff_line_count, guard_ai_tool, normalize_tool_input


async def test_normalized_arguments_and_redacted_callback_failure():
    schema = {
        "name": "write_file",
        "parameters": {
            "required": ["path", "content"],
            "properties": {
                "path": {"type": "string"},
                "content": {"type": "string"},
                "note": {"type": "string"},
            },
        },
    }
    assert normalize_tool_input(
        schema, {"file": "sample.txt", "body": "", "note": False}
    ) == {
        "input": {
            "file": "sample.txt",
            "path": "sample.txt",
            "body": "",
            "content": "",
            "note": "false",
        },
        "missing": [],
        "aliased": ["file→path", "body→content"],
    }
    assert normalize_tool_input(schema, {"file": "  ", "body": 42})["missing"] == [
        "path"
    ]
    assert normalize_tool_input(schema, ["not an object"])["missing"] == [
        "path",
        "content",
    ]
    token = uuid4().hex

    async def execute(argument):
        if "path" not in argument or "content" not in argument:
            raise KeyError("missing")
        assert argument["path"] == "sample.txt"
        raise RuntimeError(f"Routine connection error {token}")

    tool = guard_ai_tool(
        {**schema, "description": "Write a fixture file", "execute": execute}
    )
    missing = await tool["execute"]({"file": "sample.txt"})
    assert 'write_file needs the parameter "content"' in missing["error"]
    result = await tool["execute"]({"file": "sample.txt", "text": ""})
    assert token not in result["error"]
    assert "Tool execution failed" in result["error"]


@pytest.mark.skipif(
    shutil.which("node") is None, reason="Requires Node TypeScript loader"
)
def test_line_diff_matches_typescript_package():
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/core/ai-tools/src/line-diff.ts"
    )
    random_generator = random.Random(158)
    samples = [
        [[], []],
        [["orig"], ["changed"]],
        [["first", "", "last"], ["first", "new", "last"]],
        [[str(i) for i in range(3000)], [str(i) for i in reversed(range(3000))]],
        [["other"] + ["repeat"] * 2100, ["repeat"] * 2100 + ["other"]],
    ]
    for _ in range(70):
        samples.append(
            [
                random_generator.choices("abcdef", k=random_generator.randint(0, 60)),
                random_generator.choices("abcdef", k=random_generator.randint(0, 60)),
            ]
        )
    outcome = subprocess.run(
        [
            "node",
            "--input-type=module",
            "--experimental-strip-types",
            "-e",
            (
                "import { readFileSync } from 'node:fs';"
                "const { diffLineCount } = await import(process.argv[1]);"
                "const cases = JSON.parse(readFileSync(0, 'utf8'));"
                "console.log(JSON.stringify(cases.map(([a,b]) => diffLineCount(a,b))));"
            ),
            source.as_uri(),
        ],
        input=json.dumps(samples),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    assert [diff_line_count(before, after) for before, after in samples] == json.loads(
        outcome.stdout
    )
