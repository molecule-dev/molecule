"""Exercise the Claude and Pi subprocess protocols at the workspace boundary."""

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath
from uuid import uuid4

import pytest
from molecule_api.agent_run import AgentRun
from molecule_api.bond import BondRegistry
from molecule_api.bonds.agent_cli import (
    AgentCliRequest,
    AgentCliResult,
    AgentWorkspace,
    ClaudeCodeRuntime,
    PiRuntime,
    SandboxAgentCliExecutor,
)

REPO = "https://example.test/molecule/fixture.git"
PI_FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "packages/api/bonds/agent-runtime/pi/src/__tests__/fixtures"
)
PATCH = "diff --git a/docs.md b/docs.md\n--- a/docs.md\n+++ b/docs.md\n@@ -1 +1 @@\n-original\n+clarified\n"


class CapturedRunner:
    def __init__(self, result: AgentCliResult) -> None:
        self.result = result
        self.calls: list[AgentCliRequest] = []

    async def execute(self, request: AgentCliRequest) -> AgentCliResult:
        self.calls.append(request)
        return self.result


async def test_claude_protocol_run_scope_usage_and_redaction():
    token = uuid4().hex
    worker = CapturedRunner(
        AgentCliResult(
            0,
            "Preparing workspace\n"
            + json.dumps(
                {
                    "is_error": False,
                    "result": f"Converted the fixture {token}",
                    "modelUsage": {
                        "claude-sonnet-5-5": {
                            "inputTokens": 14,
                            "outputTokens": 2,
                            "cacheReadInputTokens": 3,
                        },
                    },
                }
            ),
            f" docs.md | 2 +-\n{PATCH}",
            "fixture-sandbox",
        )
    )
    runtime = ClaudeCodeRuntime(executor=worker, authorized_repos=(REPO,))
    registry = AgentRun(BondRegistry())
    registry.set_provider(runtime)
    logs = []
    spec = {
        "repoUrl": REPO,
        "baseBranch": "topic/update",
        "instructions": "Clarify the documentation",
        "allowedHosts": ["api.anthropic.com"],
    }
    result = await registry.run(
        spec,
        {
            "env": {"ANTHROPIC_API_KEY": token, "GITHUB_TOKEN": uuid4().hex},
            "onLog": logs.append,
        },
    )
    [launch] = worker.calls
    assert launch.input == spec["instructions"]
    assert launch.input not in launch.argv
    assert launch.env == {"ANTHROPIC_API_KEY": token}
    assert token not in repr(launch)
    assert launch.api_host == "api.anthropic.com"
    assert launch.package == "@anthropic-ai/claude-code@2.1.289"
    assert "--dangerously-skip-permissions" not in launch.argv
    assert launch.argv[launch.argv.index("--tools") + 1] == "Read,Edit,Write,Glob,Grep"
    assert result["exitStatus"] == "completed"
    assert result["patch"] == PATCH
    assert result["usage"] == {
        "inputTokens": 14,
        "outputTokens": 2,
        "cacheReadTokens": 3,
        "cacheCreationTokens": 0,
    }
    assert result["sandboxId"] == "fixture-sandbox"
    assert logs == ["Converted the fixture [REDACTED]"]
    with pytest.raises(ValueError, match="configured scope"):
        await registry.run(
            {**spec, "repoUrl": "https://example.test/other/repo"}, {"env": {}}
        )
    with pytest.raises(ValueError, match="run allowlist"):
        await registry.run(
            {**spec, "allowedHosts": []}, {"env": {"ANTHROPIC_API_KEY": token}}
        )
    worker.result = AgentCliResult(0, worker.result.stdout, PATCH + token)
    broken = await runtime.run(spec, {"env": {"ANTHROPIC_API_KEY": token}})
    assert broken["exitStatus"] == "failed" and not broken["patch"]
    assert token not in broken["logs"]


@pytest.mark.parametrize(
    ("fixture", "status"),
    [("success-synthetic.jsonl", "completed"), ("error-401-v1.0.0.jsonl", "failed")],
)
async def test_pi_checked_in_vendor_event_fixtures(fixture, status):
    stdout = (PI_FIXTURES / fixture).read_bytes().decode("utf8")
    worker = CapturedRunner(AgentCliResult(0, stdout, PATCH))
    runtime = PiRuntime(executor=worker, authorized_repos=(REPO,))
    result = await runtime.run(
        {"repoUrl": REPO, "instructions": "Check the sum"},
        {"env": {"ANTHROPIC_API_KEY": uuid4().hex, "OPENAI_API_KEY": uuid4().hex}},
    )
    [launch] = worker.calls
    assert launch.package == "@earendil-works/pi-coding-agent@1.0.0"
    assert "--no-approve" in launch.argv
    assert launch.argv[launch.argv.index("--tools") + 1] == "read,edit,write"
    assert list(launch.env) == ["ANTHROPIC_API_KEY"]
    assert result["exitStatus"] == status
    if status == "completed":
        assert result["logs"] == "Done \u2028 the sum now adds."
        assert result["patch"] == PATCH
        assert result["usage"] == {
            "inputTokens": 2900,
            "outputTokens": 140,
            "cacheReadTokens": 1100,
            "cacheCreationTokens": 1100,
        }
    else:
        assert result["patch"] == ""
        assert result["usage"]["inputTokens"] == 0


async def test_agent_runner_wait_timeout_and_signal_release_executor():
    started, finished = asyncio.Event(), asyncio.Event()

    class WaitingRunner:
        async def execute(self, request):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                finished.set()

    runtime = PiRuntime(executor=WaitingRunner(), authorized_repos=(REPO,))
    credentials = {"OPENAI_API_KEY": uuid4().hex}
    spec = {
        "repoUrl": REPO,
        "instructions": "Review the change",
        "model": "openai/fixture",
    }
    assert (await runtime.run({**spec, "timeoutMs": 20}, {"env": credentials}))[
        "exitStatus"
    ] == "timeout"
    assert finished.is_set()
    started.clear()
    finished.clear()
    signal = asyncio.Event()
    task = asyncio.create_task(
        runtime.run(spec, {"env": credentials, "signal": signal})
    )
    await asyncio.wait_for(started.wait(), 1)
    signal.set()
    assert (await task)["exitStatus"] == "cancelled"
    assert finished.is_set()


async def test_agent_uses_provisioned_sandbox_and_separate_input():
    credential = uuid4().hex
    events = []

    class WorkspaceSandbox:
        id = "disposable-checkout"

        async def exec(self, command, options):
            events.append(("exec", command, options))
            return {
                "stdout": json.dumps({"is_error": False, "result": "Updated the docs"}),
                "stderr": "",
                "exitCode": 0,
            }

        async def write_file(self, path, text):
            events.append(("input", path, text))

    async def patch():
        events.append(("collect",))
        return PATCH

    @asynccontextmanager
    async def open_workspace(repo, branch, host, package):
        events.append(("open", repo, branch, host, package))
        try:
            yield AgentWorkspace(
                WorkspaceSandbox(), PurePosixPath("/workspace/checked-out"), patch
            )
        finally:
            events.append(("dispose",))

    runtime = ClaudeCodeRuntime(
        executor=SandboxAgentCliExecutor(open_workspace), authorized_repos=(REPO,)
    )
    output = await runtime.run(
        {"repoUrl": REPO, "baseBranch": "main", "instructions": "Explain the fixture"},
        {"env": {"ANTHROPIC_API_KEY": credential}},
    )
    assert [event[0] for event in events] == [
        "open",
        "exec",
        "input",
        "exec",
        "collect",
        "dispose",
    ]
    assert events[0][1:4] == (REPO, "main", "api.anthropic.com")
    assert "env" not in events[1][2]
    assert events[2][2] == "Explain the fixture"
    assert events[2][1] in events[3][1]
    assert events[2][2] not in events[3][1]
    assert events[3][2]["cwd"] == "/workspace/checked-out"
    assert events[3][2]["env"] == {"ANTHROPIC_API_KEY": credential}
    assert output["exitStatus"] == "completed" and output["patch"] == PATCH
