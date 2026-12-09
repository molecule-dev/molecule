"""Exercise the Claude and Pi subprocess protocols at the workspace boundary."""

import asyncio
import json
import shlex
from contextlib import asynccontextmanager
from pathlib import Path, PurePosixPath
from uuid import uuid4

import pytest
from molecule_api.agent_run import AgentRun
from molecule_api.bond import BondRegistry
from molecule_api.bonds.agent_cli import (
    DEFAULT_PI_MODEL_MAP,
    PI_PROVIDERS,
    AgentCliRequest,
    AgentCliResult,
    AgentWorkspace,
    ClaudeCodeRuntime,
    PiRuntime,
    SandboxAgentCliExecutor,
    resolve_pi_model,
)
from molecule_api.bonds.pi_events import split_jsonl_records, summarize_pi_events
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.project import from_environment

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


async def test_claude_custom_https_auth_is_routed_to_the_authorized_workspace():
    credential = uuid4().hex
    worker = CapturedRunner(AgentCliResult(0, '{"is_error":false,"result":"Updated"}'))
    runtime = ClaudeCodeRuntime(executor=worker, authorized_repos=(REPO,))
    spec = {
        "repoUrl": REPO,
        "instructions": "Clarify the documentation",
        "allowedHosts": ["models.example.test"],
    }
    env = {
        "ANTHROPIC_AUTH_TOKEN": credential,
        "ANTHROPIC_BASE_URL": "https://models.example.test/v1",
        "UNRELATED": uuid4().hex,
    }
    assert (await runtime.run(spec, {"env": env}))["exitStatus"] == "completed"
    [launch] = worker.calls
    assert launch.api_host == "models.example.test"
    assert launch.env == {
        key: value for key, value in env.items() if key.startswith("ANTHROPIC_")
    }
    assert credential not in repr(launch)
    with pytest.raises(ValueError, match="run allowlist"):
        await runtime.run(
            spec, {"env": {**env, "ANTHROPIC_BASE_URL": "https://another.example.test"}}
        )
    with pytest.raises(ValueError, match="HTTPS"):
        await runtime.run(
            spec, {"env": {**env, "ANTHROPIC_BASE_URL": "http://models.example.test"}}
        )


@pytest.mark.parametrize("runtime_type", [ClaudeCodeRuntime, PiRuntime])
async def test_managed_agent_provider_from_scaffold_checks_egress_and_retires(
    runtime_type, monkeypatch
):
    repository = "https://github.com/example-team/owned-fixture"
    monkeypatch.setenv("MOLECULE_AGENT_REPOSITORIES", repository)
    model_credential = uuid4().hex
    repository_credential = "ghp_" + uuid4().hex
    chronology = []
    files = {}
    mark_open = False
    pi = runtime_type is PiRuntime

    class Workspace:
        id = "isolated-fixture"

        async def apply_network(self, hosts):
            assert "api.anthropic.com" in hosts and "example.com" not in hosts
            chronology.append("policy")

        async def exec(self, command, options):
            assert (
                model_credential not in command and repository_credential not in command
            )
            argv = shlex.split(command)
            chronology.append(argv[0])
            stdout = ""
            if argv[0] == "curl":
                assert not files and "env" not in options
                denied = argv[-1] == "https://example.com/"
                return {
                    "stdout": "",
                    "stderr": "",
                    "exitCode": 7 if denied and not mark_open else 0,
                }
            if argv[0] == "git" and argv[1] == "clone":
                assert repository in argv
                git = options["env"]
                assert repository_credential in files[git["GIT_ASKPASS"]]
                assert repository_credential not in git.values()
            if argv[0] == "npm":
                version = (
                    "@earendil-works/pi-coding-agent@1.0.0"
                    if pi
                    else "@anthropic-ai/claude-code@2.1.289"
                )
                assert argv[-1] == version and ("--ignore-scripts" in argv) is pi
            if argv[0].endswith(("/pi", "/claude")):
                env = options["env"]
                assert (
                    env["ANTHROPIC_API_KEY"] == model_credential
                    and "GITHUB_TOKEN" not in env
                )
                assert files[argv[-1]] == "Clarify the fixture documentation"
                assert not any(name.endswith("/git-askpass") for name in files)
                stdout = (
                    (PI_FIXTURES / "success-synthetic.jsonl").read_text()
                    if pi
                    else json.dumps(
                        {"is_error": False, "result": "Updated the fixture"}
                    )
                )
            if command == "git add -A && git diff --cached":
                stdout = PATCH
            return {"stdout": stdout, "stderr": "", "exitCode": 0}

        async def write_file(self, path, content):
            chronology.append("file")
            files[path] = content

        async def delete_file(self, path):
            chronology.append("remove-helper")
            del files[path]

    class Provider:
        async def create(self, _):
            pytest.fail("Agent runs should prefer sandbox kill deadlines")

        async def create_ephemeral(self, config, timeout):
            assert config["env"] == {} and timeout > 0
            chronology.append("create")
            return Workspace()

        async def get(self, _):
            return None

        async def list(self, _):
            return []

        async def destroy(self, sandbox_id):
            assert sandbox_id == "isolated-fixture"
            chronology.append("destroy")
            files.clear()

    app = from_environment(
        SQLitePool(":memory:"),
        (),
        providers={"code-sandbox": Provider(), "agent-runtime": runtime_type()},
    )
    binding = AgentRun(app.state.bonds)
    args = {
        "repoUrl": repository,
        "baseBranch": "topic/review",
        "instructions": "Clarify the fixture documentation",
    }
    environment = {
        "ANTHROPIC_API_KEY": model_credential,
        "GITHUB_TOKEN": repository_credential,
    }
    result = await binding.run(args, {"env": environment})
    assert result["exitStatus"] == "completed" and result["patch"] == PATCH
    assert result["sandboxId"] == "isolated-fixture"
    assert (
        chronology[:3] == ["create", "policy", "curl"] and chronology[-1] == "destroy"
    )
    assert (
        not files
        and model_credential not in repr(result)
        and repository_credential not in repr(result)
    )
    chronology.clear()
    mark_open = True
    refused = await binding.run(args, {"env": environment})
    assert refused["exitStatus"] == "failed"
    assert (
        chronology[-1] == "destroy"
        and "file" not in chronology
        and "git" not in chronology
    )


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
    assert "OPENAI_API_KEY" not in launch.env
    assert launch.env["PI_TELEMETRY"] == "0"
    assert result["exitStatus"] == status
    if status == "completed":
        assert result["logs"].split("\n") == [
            "[pi] edit src/math.ts",
            "[pi] context compacted (threshold)",
            "Done \u2028 the sum now adds.",
        ]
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


async def test_pi_events_and_model_catalog_match_original(run_original_provider):
    streams = [
        (PI_FIXTURES / fixture).read_bytes().decode("utf8")
        for fixture in ("success-synthetic.jsonl", "error-401-v1.0.0.jsonl")
    ]
    streams.append(
        "fixture preface\n"
        '{"type":"session"}\n'
        '{"type":"auto_retry_start","attempt":1,"maxAttempts":2}\n'
        '{"type":"auto_retry_end","success":false,"finalError":"bad credential"}\n'
        '{"type":"auto_retry_end","success":true}\n'
        '{"type":"tool_execution_end","toolName":"read","isError":true}'
    )
    original = await run_original_provider(
        "bonds/agent-runtime/pi",
        """
        console.log(JSON.stringify(data.map(text => ({
          records: provider.splitJsonlRecords(text), summary: provider.summarizePiEvents(text)
        }))));
        """,
        streams,
        entry="events",
    )
    assert original == [
        {"records": split_jsonl_records(stream), "summary": summarize_pi_events(stream)}
        for stream in streams
    ]
    models = [*DEFAULT_PI_MODEL_MAP, "openrouter/qwen/qwen3-coder"]
    original = await run_original_provider(
        "bonds/agent-runtime/pi",
        """
        console.log(JSON.stringify({
          models: provider.DEFAULT_MODEL_MAP, providers: provider.PI_PROVIDERS,
          resolved: data.map(model => provider.resolvePiModel(model, provider.DEFAULT_MODEL_MAP, provider.PI_PROVIDERS)),
        }));
        """,
        models,
        entry="models",
    )
    assert original == {
        "models": DEFAULT_PI_MODEL_MAP,
        "providers": PI_PROVIDERS,
        "resolved": [resolve_pi_model(model) for model in models],
    }


async def test_pi_runtime_overrides_and_wrong_model_are_reported_without_secrets():
    secret = uuid4().hex
    stdout = "\n".join(
        map(
            json.dumps,
            (
                {"type": "session"},
                {
                    "type": "message_end",
                    "message": {
                        "role": "assistant",
                        "provider": "fixture",
                        "model": "different",
                        "stopReason": "stop",
                        "content": [{"type": "text", "text": secret}],
                    },
                },
                {"type": "agent_settled"},
            ),
        )
    )
    worker = CapturedRunner(AgentCliResult(0, stdout, PATCH))
    runtime = PiRuntime(
        executor=worker,
        authorized_repos=(REPO,),
        model_map={"named": "fixture/requested:high"},
        providers={
            "fixture": {"keyEnv": "FIXTURE_API_KEY", "host": "model.example.test"}
        },
        default_model="named",
        cli_package="@fixture/coding-cli@1.2.3",
        setup_slack_ms=7000,
        approve_project_files=True,
        tools=("read", "edit"),
    )
    result = await runtime.run(
        {
            "repoUrl": REPO,
            "instructions": "Summarize an authorized fixture",
            "timeoutMs": 3000,
        },
        {"env": {"FIXTURE_API_KEY": secret}, "onLog": lambda _: None},
    )
    [request] = worker.calls
    assert request.argv[-4:] == (
        "--model",
        "fixture/requested:high",
        "--tools",
        "read,edit",
    )
    assert "--approve" in request.argv and request.api_host == "model.example.test"
    assert (
        request.timeout_ms == 10_000 and request.package == "@fixture/coding-cli@1.2.3"
    )
    assert result["exitStatus"] == "failed" and result["patch"] == ""
    assert "fixture/different" in result["logs"] and secret not in result["logs"]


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
