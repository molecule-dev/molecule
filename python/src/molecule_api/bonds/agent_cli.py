"""Claude Code and Pi adapters for an application-owned isolated workspace runner."""

import asyncio
import json
import math
import re
import shlex
import time
from collections.abc import Awaitable, Callable, Mapping
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Literal, Protocol, TypedDict
from urllib.parse import urlsplit
from uuid import uuid4

from molecule_api.agent_run import (
    AgentRunArtifact,
    AgentRunOptions,
    AgentRunSpec,
    AgentRunUsage,
)
from molecule_api.code_sandbox import Sandbox

_REPO_PATH = re.compile(r"/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")
_SELECTOR = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}")
_CLAUDE = "claude-sonnet-5-5"
_LOG_LIMIT = 16_384
_STREAM_LIMIT = 8_388_608


@dataclass(frozen=True)
class AgentCliRequest:
    """Arguments for the CLI in a disposable, repository-scoped workspace."""

    repository: str
    base_branch: str | None
    package: str
    argv: tuple[str, ...]
    input: str = field(repr=False)
    env: Mapping[str, str] = field(repr=False)
    api_host: str
    timeout_ms: float


@dataclass(frozen=True)
class AgentCliResult:
    exit_code: int
    stdout: str = field(repr=False)
    patch: str = field(default="", repr=False)
    sandbox_id: str | None = None


class AgentCliExecutor(Protocol):
    async def execute(self, request: AgentCliRequest) -> AgentCliResult: ...


@dataclass(frozen=True)
class AgentWorkspace:
    sandbox: Sandbox
    checkout: PurePosixPath
    collect_patch: Callable[[], Awaitable[str]]


type OpenAgentWorkspace = Callable[
    [str, str | None, str, str], AbstractAsyncContextManager[AgentWorkspace]
]


class SandboxAgentCliExecutor:
    """Run an installed CLI in a disposable checkout provided by the application.

    The opener prepares the requested revision, pins the indicated CLI package,
    and enforces the provider's egress and process isolation for the workspace.
    Credentials are delivered only to the agent process after the opener returns.
    """

    def __init__(self, open_workspace: OpenAgentWorkspace) -> None:
        self._open_workspace = open_workspace

    async def execute(self, request: AgentCliRequest) -> AgentCliResult:
        deadline = time.monotonic() + request.timeout_ms / 1000
        async with self._open_workspace(
            request.repository, request.base_branch, request.api_host, request.package
        ) as workspace:
            if not workspace.checkout.is_absolute() or ".." in workspace.checkout.parts:
                raise ValueError(
                    "The agent checkout requires an absolute workspace path"
                )
            scratch = f"/tmp/molecule-agent-{uuid4().hex}"
            prompt = scratch + "/input"
            sandbox = workspace.sandbox

            def timeout() -> float:
                remaining = (deadline - time.monotonic()) * 1000
                if remaining <= 0:
                    raise TimeoutError
                return remaining

            directory = await sandbox.exec(
                f"umask 077 && mkdir -- {shlex.quote(scratch)}", {"timeout": timeout()}
            )
            if directory["exitCode"]:
                raise RuntimeError(
                    "The agent workspace could not prepare its input directory"
                )
            await sandbox.write_file(prompt, request.input)
            completed = await sandbox.exec(
                f"{shlex.join(request.argv)} < {shlex.quote(prompt)}",
                {
                    "cwd": str(workspace.checkout),
                    "env": request.env,
                    "timeout": timeout(),
                },
            )
            if completed["exitCode"]:
                return AgentCliResult(
                    completed["exitCode"], completed["stdout"], sandbox_id=sandbox.id
                )
            async with asyncio.timeout(timeout() / 1000):
                patch = await workspace.collect_patch()
            return AgentCliResult(0, completed["stdout"], patch, sandbox.id)


class _Summary(TypedDict, total=False):
    completed: bool
    text: str
    usage: AgentRunUsage
    status: Literal["failed", "cancelled"]


def _usage(fields: object, names: tuple[str, str, str, str]) -> AgentRunUsage | None:
    if not isinstance(fields, dict):
        return None
    count = [
        v if type(v) is int and v >= 0 else 0
        for name in names
        for v in (fields.get(name),)
    ]
    input_tokens, output_tokens, cache_read, cache_creation = count
    return {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read,
        "cacheCreationTokens": cache_creation,
    }


def _decode_claude(text: str) -> _Summary:
    first = text.find("{")
    try:
        result = json.loads(text[first:]) if first >= 0 else None
    except ValueError:
        return {"completed": False}
    if not isinstance(result, dict):
        return {"completed": False}
    error = result.get("is_error")
    summary: _Summary = {
        "completed": error is False
        or (error is None and result.get("subtype") == "success")
    }
    if isinstance(answer := result.get("result"), str):
        summary["text"] = answer
    model_usage = result.get("modelUsage", {})
    if isinstance(model_usage, dict):
        keys = (
            "inputTokens",
            "outputTokens",
            "cacheReadInputTokens",
            "cacheCreationInputTokens",
        )
        for fields in model_usage.values():
            usage = _usage(fields, keys)
            if usage and usage["inputTokens"] + usage["outputTokens"]:
                summary["usage"] = usage
                return summary
    if usage := _usage(
        result.get("usage"),
        (
            "input_tokens",
            "output_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        ),
    ):
        summary["usage"] = usage
    return summary


def _decode_pi(text: str) -> _Summary:
    summary: _Summary = {"completed": False}
    session = settled = retry_failure = False
    stop_reason = None
    total: AgentRunUsage = {
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadTokens": 0,
        "cacheCreationTokens": 0,
    }
    has_usage = False
    for index, raw in enumerate(line for line in text.split("\n") if line.strip()):
        try:
            event = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        fields = None
        match event.get("type"):
            case "session":
                session = index == 0
            case "agent_settled":
                settled = True
            case "message_end":
                message = event.get("message")
                if not isinstance(message, dict) or message.get("role") != "assistant":
                    continue
                stop_reason = message.get("stopReason")
                fields = message.get("usage")
                content = message.get("content", [])
                if isinstance(content, list):
                    summary["text"] = "\n\n".join(
                        block["text"]
                        for block in content
                        if isinstance(block, dict)
                        and block.get("type") == "text"
                        and isinstance(block.get("text"), str)
                    )
            case "compaction_end":
                result = event.get("result")
                if isinstance(result, dict):
                    fields = result.get("usage")
            case "auto_retry_end":
                retry_failure = event.get("success") is False
        if usage := _usage(fields, ("input", "output", "cacheRead", "cacheWrite")):
            has_usage = True
            total["inputTokens"] += usage["inputTokens"]
            total["outputTokens"] += usage["outputTokens"]
            total["cacheReadTokens"] += usage.get("cacheReadTokens", 0)
            total["cacheCreationTokens"] += usage.get("cacheCreationTokens", 0)
    if has_usage:
        summary["usage"] = total
    if stop_reason == "aborted":
        summary["status"] = "cancelled"
    summary["completed"] = (
        session
        and settled
        and not retry_failure
        and stop_reason in ("stop", "length", "end_turn")
    )
    return summary


def _validate_repo(repository: str, approved: frozenset[str]) -> None:
    parsed = urlsplit(repository)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.port not in (None, 443)
        or parsed.query
        or parsed.fragment
        or not _REPO_PATH.fullmatch(parsed.path)
        or any(part in {".", ".."} for part in parsed.path.split("/"))
        or repository not in approved
    ):
        raise ValueError(
            "The repository is outside this agent runtime's configured scope"
        )


def _redact(value: str, environment: Mapping[str, str]) -> str:
    for secret in sorted(
        {item for item in environment.values() if item}, key=len, reverse=True
    ):
        value = value.replace(secret, "[REDACTED]")
    return value


class _AgentCli:
    name: str
    package: str
    decode: Callable[[str], _Summary]

    def __init__(
        self,
        *,
        executor: AgentCliExecutor | None = None,
        authorized_repos: tuple[str, ...] = (),
        timeout_ms: float = 600_000,
        default_model: str = _CLAUDE,
    ) -> None:
        self._executor = executor
        self._repos = frozenset(authorized_repos)
        self._timeout_ms = timeout_ms
        self._default_model = default_model

    def _command(
        self, model: str, environment: Mapping[str, str]
    ) -> tuple[tuple[str, ...], str, Mapping[str, str]]:
        raise NotImplementedError

    async def run(
        self, spec: AgentRunSpec, options: AgentRunOptions
    ) -> AgentRunArtifact:
        started = time.monotonic()

        def artifact(
            status: Literal["completed", "failed", "cancelled", "timeout"],
            log: str = "",
        ) -> AgentRunArtifact:
            return {
                "exitStatus": status,
                "logs": log,
                "patch": "",
                "computeMs": (time.monotonic() - started) * 1000,
            }

        signal = options.get("signal")
        if signal is not None and signal.is_set():
            return artifact("cancelled")
        if self._executor is None:
            raise RuntimeError(
                "The agent runtime requires an application-owned isolated workspace runner"
            )
        _validate_repo(spec["repoUrl"], self._repos)
        branch = spec.get("baseBranch")
        if branch is not None and (
            not _SELECTOR.fullmatch(branch) or ".." in branch or ":" in branch
        ):
            raise ValueError("The agent runtime received an invalid Git branch")
        model = spec.get("model", self._default_model)
        if not _SELECTOR.fullmatch(model):
            raise ValueError("The agent runtime received an invalid model identifier")
        timeout = spec.get("timeoutMs", self._timeout_ms)
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("The agent runtime requires a finite positive timeout")
        argv, api_host, env = self._command(model, options["env"])
        if "allowedHosts" in spec and api_host not in spec["allowedHosts"]:
            raise ValueError("The configured model host is outside the run allowlist")
        launch = AgentCliRequest(
            repository=spec["repoUrl"],
            base_branch=branch,
            package=self.package,
            argv=argv,
            input=spec["instructions"],
            env=env,
            api_host=api_host,
            timeout_ms=timeout,
        )
        runner = asyncio.create_task(self._executor.execute(launch))
        cancel = asyncio.create_task(signal.wait()) if signal is not None else None
        tasks = [runner] if cancel is None else [runner, cancel]
        try:
            done, _ = await asyncio.wait(
                tasks, timeout=timeout / 1000, return_when=asyncio.FIRST_COMPLETED
            )
            if cancel is not None and cancel in done:
                return artifact("cancelled")
            if runner not in done:
                return artifact("timeout")
            result = runner.result()
        except TimeoutError:
            return artifact("timeout")
        except Exception:  # noqa: BLE001 - runner errors may contain per-run credentials
            return artifact("failed", "The isolated workspace runner failed")
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        if len(result.stdout) > _STREAM_LIMIT or len(result.patch) > _STREAM_LIMIT:
            return artifact(
                "failed", "The isolated workspace result exceeds its size limit"
            )
        summary = self.decode(result.stdout)
        status = (
            "completed"
            if result.exit_code == 0 and summary.get("completed")
            else summary.get("status", "failed")
        )
        log = _redact(summary.get("text", ""), options["env"])[-_LOG_LIMIT:]
        output = artifact(status, log)
        if log and (on_log := options.get("onLog")):
            on_log(log)
        if usage := summary.get("usage"):
            output["usage"] = usage
        if result.sandbox_id:
            output["sandboxId"] = _redact(result.sandbox_id, options["env"])
        if status == "completed" and "diff --git " in result.patch:
            patch = (
                result.patch[result.patch.index("diff --git ") :].rstrip("\n") + "\n"
            )
            if patch != _redact(patch, options["env"]):
                return artifact("failed", "The patch contains a per-run credential")
            output["patch"] = patch
        return output


class ClaudeCodeRuntime(_AgentCli):
    name = "claude-code"
    package = "@anthropic-ai/claude-code@2.1.289"
    decode = staticmethod(_decode_claude)

    def _command(
        self, model: str, environment: Mapping[str, str]
    ) -> tuple[tuple[str, ...], str, Mapping[str, str]]:
        key = environment.get("ANTHROPIC_API_KEY")
        if not key:
            raise ValueError(
                "ANTHROPIC_API_KEY is required for the Claude Code runtime"
            )
        return (
            (
                "claude",
                "-p",
                "--output-format",
                "json",
                "--model",
                model,
                "--tools",
                "Read,Edit,Write,Glob,Grep",
                "--setting-sources",
                "user",
                "--permission-mode",
                "acceptEdits",
            ),
            "api.anthropic.com",
            {"ANTHROPIC_API_KEY": key},
        )


_PI_PROVIDERS = {
    "anthropic": ("ANTHROPIC_API_KEY", "api.anthropic.com"),
    "openai": ("OPENAI_API_KEY", "api.openai.com"),
    "google": ("GEMINI_API_KEY", "generativelanguage.googleapis.com"),
    "xai": ("XAI_API_KEY", "api.x.ai"),
    "deepseek": ("DEEPSEEK_API_KEY", "api.deepseek.com"),
    "moonshotai": ("MOONSHOT_API_KEY", "api.moonshot.ai"),
    "minimax": ("MINIMAX_API_KEY", "api.minimax.io"),
    "openrouter": ("OPENROUTER_API_KEY", "openrouter.ai"),
}


_PI_MODELS = {
    "claude-fable-5-1": "anthropic/claude-fable-5-1",
    "claude-fable-5": "anthropic/claude-fable-5",
    "claude-opus-5-5": "anthropic/claude-opus-5-5",
    "claude-opus-5": "anthropic/claude-opus-5",
    "claude-opus-4-8": "anthropic/claude-opus-4-8",
    "claude-sonnet-5-5": "anthropic/claude-sonnet-5-5",
    "claude-sonnet-5": "anthropic/claude-sonnet-5",
    "claude-opus-4-7": "anthropic/claude-opus-4-7",
    "claude-opus-4-6": "anthropic/claude-opus-4-6",
    "claude-sonnet-4-6": "anthropic/claude-sonnet-4-6",
    "claude-haiku-5-5": "anthropic/claude-haiku-5-5",
    "claude-haiku-4-5-20251001": "anthropic/claude-haiku-4-5-20251001",
    "gpt-6-astra": "openai/gpt-6-astra",
    "gpt-6.1-sol": "openai/gpt-6.1-sol",
    "gpt-6.1-terra": "openai/gpt-6.1-terra",
    "gpt-6.2-sol": "openai/gpt-6.2-sol",
    "gpt-6.2-astra": "openai/gpt-6.2-astra",
    "gpt-6-sol": "openai/gpt-6-sol",
    "gpt-6-luna": "openai/gpt-6-luna",
    "gpt-5.6-sol": "openai/gpt-5.6-sol",
    "gpt-5.6-terra": "openai/gpt-5.6-terra",
    "gpt-5.6-luna": "openai/gpt-5.6-luna",
    "gpt-5.5": "openai/gpt-5.5",
    "gpt-5.4": "openai/gpt-5.4",
    "gpt-5.4-mini": "openai/gpt-5.4-mini",
    "gemini-4-hydrogen": "google/gemini-4-hydrogen",
    "gemini-4-argon": "google/gemini-4-argon",
    "gemini-4-neon": "google/gemini-4-neon",
    "gemini-3.8-flash": "google/gemini-3.8-flash",
    "gemini-3.7-flash": "google/gemini-3.7-flash",
    "gemini-3.6-flash": "google/gemini-3.6-flash",
    "gemini-3.5-flash": "google/gemini-3.5-flash",
    "gemini-3.1-pro-preview": "google/gemini-3.1-pro-preview",
    "grok-4.7": "xai/grok-4.7",
    "grok-4.6": "xai/grok-4.6",
    "grok-4.5": "xai/grok-4.5",
    "grok-4.3": "xai/grok-4.3",
    "deepseek-v4-pro": "deepseek/deepseek-v4-pro",
    "deepseek-flash": "deepseek/deepseek-flash",
    "deepseek-v4-flash": "deepseek/deepseek-v4-flash",
    "deepseek-v4-flash-vision-exp": "deepseek/deepseek-v4-flash-vision-exp",
    "kimi-k3": "moonshotai/kimi-k3",
    "kimi-k3.1-pro-highspeed": "moonshotai/kimi-k3.1-pro-highspeed",
    "kimi-k3.1-pro": "moonshotai/kimi-k3.1-pro",
    "kimi-k2.7-code": "moonshotai/kimi-k2.7-code",
    "kimi-k2.6": "moonshotai/kimi-k2.6",
    "minimax-m3": "minimax/MiniMax-M3",
    "minimax-m3.1-flash": "minimax/MiniMax-M3.1-Flash",
    "minimax-m4": "minimax/MiniMax-M4",
    "minimax-m2.7": "minimax/MiniMax-M2.7",
}


class PiRuntime(_AgentCli):
    name = "pi"
    package = "@earendil-works/pi-coding-agent@1.0.0"
    decode = staticmethod(_decode_pi)

    def __init__(
        self, *, model_map: Mapping[str, str] | None = None, **options
    ) -> None:
        super().__init__(**options)
        self._models = {**_PI_MODELS, **(model_map or {})}

    def _command(
        self, model: str, environment: Mapping[str, str]
    ) -> tuple[tuple[str, ...], str, Mapping[str, str]]:
        qualified = self._models.get(model, model)
        provider, _, vendor_model = qualified.partition("/")
        if (
            provider not in _PI_PROVIDERS
            or not vendor_model
            or not _SELECTOR.fullmatch(qualified)
        ):
            raise ValueError(
                "The Pi model requires a registered provider and a model identifier"
            )
        key_name, host = _PI_PROVIDERS[provider]
        if not (key := environment.get(key_name)):
            raise ValueError(f"{key_name} is required for the selected Pi model")
        return (
            (
                "pi",
                "--mode",
                "json",
                "--no-session",
                "--offline",
                "--no-approve",
                "--model",
                qualified,
                "--tools",
                "read,edit,write",
            ),
            host,
            {key_name: key},
        )
