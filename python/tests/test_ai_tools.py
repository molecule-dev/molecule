"""Check AI tool inputs and edit summaries against shared public behavior."""

import asyncio
import json
import os
import random
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from molecule_api.ai_tools import (
    create_deferred_tool_catalog,
    diff_line_count,
    guard_ai_tool,
    normalize_tool_input,
)
from molecule_api.ai_tools_native import LocalToolBackend, NativeAiTools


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


async def test_deferred_catalog_matches_original_selection_and_permissions(
    run_original_provider,
):
    definitions = [
        {
            "name": name,
            "description": f"{name} description. Additional line",
            "parameters": {"type": "object"},
        }
        for name in ("read_file", "edit_file", "load_tools", "save_plan")
    ]
    steps = [
        {"send": ["edit_file", "edit_file"]},
        {"send": ["unavailable", "save_plan"]},
        {"send": ["save_plan", "read_file"]},
        {"hide": "edit_file"},
        {"send": []},
    ]
    native = await run_original_provider(
        "core/ai-tools",
        """
        const blocked = new Set();
        const loaded = [];
        const catalog = provider.createDeferredToolCatalog({
          available: () => data.definitions.filter(tool => !blocked.has(tool.name)),
          initialNames: new Set(['read_file']),
          onLoad: names => loaded.push(names),
        });
        const snapshots = [];
        for (const step of data.steps) {
          if (step.hide) blocked.add(step.hide);
          snapshots.push({
            result: step.send ? await catalog.loader.execute({names: step.send}) : null,
            names: catalog.select().map(tool => tool.name),
            description: catalog.loader.description,
          });
        }
        console.log(JSON.stringify({loaded, snapshots, schema: catalog.loader.parameters}));
        """,
        {"definitions": definitions, "steps": steps},
        entry="tool-catalog",
    )
    blocked = set()
    loaded = []
    catalog = create_deferred_tool_catalog(
        lambda: [tool for tool in definitions if tool["name"] not in blocked],
        ["read_file"],
        on_load=loaded.append,
    )
    snapshots = []
    for step in steps:
        if "hide" in step:
            blocked.add(step["hide"])
        result = (
            await catalog.loader["execute"]({"names": step["send"]})
            if "send" in step
            else None
        )
        snapshots.append(
            {
                "result": result,
                "names": [tool["name"] for tool in catalog.select()],
                "description": catalog.loader["description"],
            }
        )
    assert native == {
        "loaded": loaded,
        "snapshots": snapshots,
        "schema": catalog.loader["parameters"],
    }


@pytest.fixture
async def native_tools():
    fixture = os.getenv("MOLECULE_TEST_AI_TOOLS_NODE_PACKAGES")
    if not fixture:
        pytest.skip("Pinned Molecule AI tools fixture is unavailable")
    runtime = NativeAiTools(fixture)
    try:
        yield runtime
    finally:
        await runtime.close()


async def test_managed_ai_tools_utilities_and_project_edits(native_tools, tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    (root / "readme.txt").write_text("before\n")
    external = tmp_path / "external.txt"
    external.write_text("outside")
    (root / "outside.txt").symlink_to(external)
    events = []

    async def after_write(path):
        events.append(Path(path).name)

    utilities = await native_tools.utilities()
    assert {
        "diffLineCount",
        "htmlOutline",
        "redactSecrets",
        "classifyRunFailure",
    } <= set(utilities)
    assert await native_tools.utility(
        "diffLineCount", ["old"], ["new"]
    ) == diff_line_count(["old"], ["new"])
    assert (
        await native_tools.utility(
            "stripTrailingSuiteFilters", "npx playwright test | tail -20"
        )
        != {}
    )

    async def compose(command, options):
        node_directory = str(Path(shutil.which("node")).parent)
        child = await asyncio.create_subprocess_exec(
            "bash",
            "-c",
            command,
            cwd=options["cwd"],
            env={"PATH": node_directory + os.pathsep + os.defpath},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(child.communicate(), 4)
        return {
            "stdout": stdout.decode(),
            "stderr": stderr.decode(),
            "exitCode": child.returncode,
        }

    toolset = await native_tools.build_tools(
        LocalToolBackend(root, runner=compose),
        {
            "include": ["read_file", "write_file", "edit_file", "exec_command"],
            "onAfterWrite": after_write,
            "blockCommand": lambda command, _path: (
                "Blocked by the fixture policy"
                if "blocked-fixture" in command
                else None
            ),
        },
    )
    try:
        descriptors = {tool["name"]: tool for tool in toolset.tools}
        assert descriptors.keys() == {
            "read_file",
            "write_file",
            "edit_file",
            "exec_command",
        }
        created = await descriptors["write_file"]["execute"](
            {"file": "new.txt", "body": "fixture\n"}
        )
        assert created["ok"] and (root / "new.txt").read_text() == "fixture\n"
        updated = await toolset.execute(
            "edit_file",
            {
                "path": "readme.txt",
                "replacements": [{"old_string": "before", "new_string": "after"}],
            },
        )
        assert updated["ok"] and (root / "readme.txt").read_text() == "after\n"
        assert events == ["new.txt", "readme.txt"]
        invalid = await toolset.execute(
            "write_file", {"path": "invalid.mjs", "content": "export const = 1"}
        )
        assert "SyntaxError" in invalid["syntaxError"]
        assert "after" in json.dumps(
            await toolset.execute("read_file", {"path": "readme.txt"})
        )
        assert "outside" not in (
            await toolset.execute("read_file", {"path": "outside.txt"})
        ).get("content", "")
        assert (
            "outside the"
            in json.dumps(
                await toolset.execute("read_file", {"path": "../external.txt"})
            ).lower()
        )
        blocked = await toolset.execute(
            "exec_command", {"command": "printf blocked-fixture"}
        )
        assert "Blocked by the fixture policy" in json.dumps(blocked)
        allowed = await toolset.execute(
            "exec_command", {"command": "printf verified-command"}
        )
        assert "verified-command" in json.dumps(allowed) and allowed["exitCode"] == 0
    finally:
        await toolset.close()


async def test_managed_playwright_feedback_tracks_revisions_and_cancels_the_owned_runner(
    native_tools,
):
    started = asyncio.Event()
    cancelled = asyncio.Event()
    invocations = []
    result_events = []
    stall = False
    spec_path = "/workspace/e2e/sample.spec.ts"

    async def load():
        return {
            "root": "/workspace",
            "sources": [],
            "specs": [
                {
                    "path": spec_path,
                    "content": "",
                    "cwd": "/workspace",
                    "command": "playwright test sample.spec.ts",
                }
            ],
        }

    async def run(spec, sources, revision, emit, last_run):
        assert spec["path"] == spec_path and last_run is None
        invocations.append((revision, sources))
        if stall:
            try:
                started.set()
                await asyncio.Future()
            finally:
                cancelled.set()
        result = {
            "spec": spec_path,
            "revision": revision,
            "status": "passed",
            "durationMs": 1,
            "failures": [],
        }
        await emit(result)
        return result

    feedback = await native_tools.create_playwright_feedback(
        load, run, on_result=result_events.append
    )
    try:
        assert await feedback.revision() == 0
        await feedback.changed(["/workspace/src/main.ts"])
        assert await feedback.revision() == 1 and not invocations
        assert [result["status"] for result in await feedback.check()] == ["passed"]
        assert await feedback.check() and len(invocations) == 1
        assert invocations[0] == (1, ["/workspace/src/main.ts"])
        assert await feedback.failing_specs() == []
        assert result_events and result_events[0]["spec"] == spec_path

        stall = True
        await feedback.changed(["/workspace/src/main.ts"])
        check = asyncio.create_task(feedback.check())
        await asyncio.wait_for(started.wait(), 2)
        await feedback.changed(["/workspace/src/main.ts"])
        await asyncio.wait_for(cancelled.wait(), 2)
        await asyncio.wait_for(check, 2)
    finally:
        await feedback.close()
