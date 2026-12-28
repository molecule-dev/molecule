"""Claude Code and Pi adapters for an application-owned isolated workspace runner."""

import asyncio
import json
import logging
import math
import os
import re
import shlex
import time
from collections.abc import Awaitable, Callable, Mapping, Sequence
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
from molecule_api.bonds.pi_events import summarize_pi_events
from molecule_api.code_sandbox import Sandbox, SandboxProvider

_REPO_PATH = re.compile(r"/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+")
_SELECTOR = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}")
_HOST = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?")
_KEY_ENV = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_PACKAGE = re.compile(
    r"(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*@\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?"
)
_THINKING_SUFFIX = re.compile(r":(?:off|minimal|low|medium|high|xhigh|max)$")
_CLAUDE = "claude-sonnet-5-5"
_LOG_LIMIT = 16_384
_STREAM_LIMIT = 8_388_608
_LOGGER = logging.getLogger(__name__)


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
    allowed_hosts: tuple[str, ...] = ()
    git_token: str = field(default="", repr=False)
    task_timeout_ms: float = 0


@dataclass(frozen=True)
class AgentCliResult:
    exit_code: int
    stdout: str = field(repr=False)
    patch: str = field(default="", repr=False)
    sandbox_id: str | None = None
    stderr: str = field(default="", repr=False)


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
                    completed["exitCode"],
                    completed["stdout"],
                    sandbox_id=sandbox.id,
                    stderr=completed["stderr"],
                )
            async with asyncio.timeout(timeout() / 1000):
                patch = await workspace.collect_patch()
            return AgentCliResult(
                0, completed["stdout"], patch, sandbox.id, completed["stderr"]
            )


class _Summary(TypedDict, total=False):
    completed: bool
    text: str
    usage: AgentRunUsage
    status: Literal["failed", "cancelled"]
    lines: list[str]
    models: list[str]
    missing_session_header: bool
    unsettled: bool
    unparsed: int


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
    events = summarize_pi_events(text)
    stop_reason = events.get("lastStopReason")
    summary: _Summary = {
        "completed": (
            events["settled"]
            and "retryFailure" not in events
            and stop_reason not in (None, "error", "aborted")
        ),
        "text": events["lastText"],
        "lines": events["lines"],
        "models": events["answeredBy"],
        "missing_session_header": not events["sawSessionHeader"],
        "unsettled": not events["settled"],
        "unparsed": events["unparsed"],
    }
    if "usage" in events:
        summary["usage"] = events["usage"]
    if events["settled"] and stop_reason == "aborted":
        summary["status"] = "cancelled"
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
        authorized_repos: Sequence[str] | None = None,
        timeout_ms: float = 600_000,
        default_model: str = _CLAUDE,
        cli_package: str | None = None,
        setup_slack_ms: float = 0,
    ) -> None:
        self._executor = executor
        self._repos = frozenset(
            authorized_repos
            if authorized_repos is not None
            else (
                address.strip()
                for address in os.getenv("MOLECULE_AGENT_REPOSITORIES", "").split(",")
                if address.strip()
            )
        )
        self._timeout_ms = timeout_ms
        self._default_model = default_model
        if cli_package is not None:
            if not _PACKAGE.fullmatch(cli_package):
                raise ValueError(
                    "The agent CLI package must use an exact registry version"
                )
            self.package = cli_package
        if not 0 <= setup_slack_ms < math.inf:
            raise ValueError(
                "The agent workspace setup budget must be nonnegative and finite"
            )
        self._setup_slack_ms = setup_slack_ms

    def set_default_sandbox_provider(
        self, get_provider: Callable[[], SandboxProvider]
    ) -> None:
        if self._executor is None:
            from molecule_api.bonds.agent_sandbox_workspace import (
                ManagedSandboxAgentExecutor,
            )

            self._executor = ManagedSandboxAgentExecutor(get_provider)
            if self._setup_slack_ms == 0:
                self._setup_slack_ms = 240_000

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
            timeout_ms=timeout + self._setup_slack_ms,
            allowed_hosts=tuple(spec.get("allowedHosts", ())),
            git_token=options["env"].get("GITHUB_TOKEN", ""),
            task_timeout_ms=timeout,
        )
        runner = asyncio.create_task(self._executor.execute(launch))
        cancel = asyncio.create_task(signal.wait()) if signal is not None else None
        tasks = [runner] if cancel is None else [runner, cancel]
        try:
            done, _ = await asyncio.wait(
                tasks,
                timeout=launch.timeout_ms / 1000,
                return_when=asyncio.FIRST_COMPLETED,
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
        if (
            max(len(result.stdout), len(result.stderr), len(result.patch))
            > _STREAM_LIMIT
        ):
            return artifact(
                "failed", "The isolated workspace result exceeds its size limit"
            )
        summary = self.decode(result.stdout)
        status = (
            "completed"
            if result.exit_code == 0 and summary.get("completed")
            else summary.get("status", "failed")
        )
        lines = list(summary.get("lines", ()))
        if summary.get("text"):
            lines.append(summary["text"][-4000:])
        if unparsed := summary.get("unparsed"):
            lines.append(f"[agent-run] {unparsed} non-JSON stdout record(s) ignored")
        if summary.get("missing_session_header"):
            lines.append(
                f"[agent-run] pi wrote no session header: {result.stderr[-1000:]}"
            )
        if summary.get("unsettled"):
            lines.append(
                f"[agent-run] pi ended before agent_settled (exit {result.exit_code})"
            )
        if self.name == "pi":
            requested = argv[argv.index("--model") + 1]
            expected = _THINKING_SUFFIX.sub("", requested)
            unexpected = [
                name for name in summary.get("models", ()) if name != expected
            ]
            if unexpected:
                status = "failed"
                lines.append(
                    f"[agent-run] pi answered with {', '.join(unexpected)}, not the requested {requested}"
                )
        redacted = [_redact(line, options["env"]) for line in lines]
        output = artifact(status, "\n".join(redacted)[-_LOG_LIMIT:])
        if on_log := options.get("onLog"):
            for line in redacted:
                try:
                    on_log(line)
                except Exception as error:  # noqa: BLE001 - observers cannot affect the run
                    _LOGGER.debug(
                        "Agent log observer failed (%s)", type(error).__name__
                    )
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
        credentials = {
            name: value
            for name in (
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
                "ANTHROPIC_BASE_URL",
            )
            if (value := environment.get(name))
        }
        if not (
            credentials.get("ANTHROPIC_API_KEY")
            or credentials.get("ANTHROPIC_AUTH_TOKEN")
        ):
            raise ValueError(
                "ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN is required for the Claude Code runtime"
            )
        base = urlsplit(
            credentials.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
        )
        host = base.hostname
        if (
            base.scheme != "https"
            or not host
            or not _HOST.fullmatch(host)
            or ".." in host
            or base.username is not None
            or base.password is not None
            or base.port not in (None, 443)
            or base.query
            or base.fragment
        ):
            raise ValueError(
                "The Claude Code runtime needs a valid HTTPS model endpoint"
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
            host,
            credentials,
        )


class PiProviderAccess(TypedDict):
    keyEnv: str
    host: str


class ResolvedPiModel(TypedDict):
    provider: str
    model: str
    qualified: str
    access: PiProviderAccess


PI_PROVIDERS: Mapping[str, PiProviderAccess] = {
    "anthropic": {"keyEnv": "ANTHROPIC_API_KEY", "host": "api.anthropic.com"},
    "openai": {"keyEnv": "OPENAI_API_KEY", "host": "api.openai.com"},
    "google": {"keyEnv": "GEMINI_API_KEY", "host": "generativelanguage.googleapis.com"},
    "xai": {"keyEnv": "XAI_API_KEY", "host": "api.x.ai"},
    "deepseek": {"keyEnv": "DEEPSEEK_API_KEY", "host": "api.deepseek.com"},
    "moonshotai": {"keyEnv": "MOONSHOT_API_KEY", "host": "api.moonshot.ai"},
    "minimax": {"keyEnv": "MINIMAX_API_KEY", "host": "api.minimax.io"},
    "openrouter": {"keyEnv": "OPENROUTER_API_KEY", "host": "openrouter.ai"},
}


DEFAULT_PI_MODEL_MAP: Mapping[str, str] = {
    "claude-fable-5-2": "anthropic/claude-fable-5-2",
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
    "claude-sonnet-5-6": "anthropic/claude-sonnet-5-6",
    "claude-opus-5-6": "anthropic/claude-opus-5-6",
    "gpt-6-astra": "openai/gpt-6-astra",
    "gpt-6.1-sol": "openai/gpt-6.1-sol",
    "gpt-6.1-terra": "openai/gpt-6.1-terra",
    "gpt-6.3-astra": "openai/gpt-6.3-astra",
    "gpt-6.3-astra-healthcare": "openai/gpt-6.3-astra-healthcare",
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
    "gemini-helium": "google/gemini-helium",
    "gemini-4-hydrogen": "google/gemini-4-hydrogen",
    "gemini-4-carbon": "google/gemini-4-carbon",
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
    "kimi-k3.2-flash": "moonshotai/kimi-k3.2-flash",
    "kimi-k2.7-code": "moonshotai/kimi-k2.7-code",
    "kimi-k2.6": "moonshotai/kimi-k2.6",
    "minimax-m3": "minimax/MiniMax-M3",
    "minimax-m3.1-flash": "minimax/MiniMax-M3.1-Flash",
    "minimax-m4": "minimax/MiniMax-M4",
    "minimax-m2.7": "minimax/MiniMax-M2.7",
}

DEFAULT_PI_CLI_PACKAGE = "@earendil-works/pi-coding-agent@1.0.0"


def resolve_pi_model(
    model: str,
    model_map: Mapping[str, str] = DEFAULT_PI_MODEL_MAP,
    providers: Mapping[str, PiProviderAccess] = PI_PROVIDERS,
) -> ResolvedPiModel:
    qualified = model_map.get(model, model)
    provider, _, vendor_model = qualified.partition("/")
    if (
        provider not in providers
        or not vendor_model
        or not _SELECTOR.fullmatch(qualified)
    ):
        raise ValueError(
            "The Pi model requires a registered provider and a model identifier"
        )
    access = providers[provider]
    if not _KEY_ENV.fullmatch(access["keyEnv"]):
        raise ValueError("Invalid Pi credential environment name")
    if not _HOST.fullmatch(access["host"]) or ".." in access["host"]:
        raise ValueError("The Pi provider requires a bare hostname")
    return {
        "provider": provider,
        "model": vendor_model,
        "qualified": qualified,
        "access": dict(access),
    }


class PiRuntime(_AgentCli):
    name = "pi"
    package = DEFAULT_PI_CLI_PACKAGE
    decode = staticmethod(_decode_pi)

    def __init__(
        self,
        *,
        model_map: Mapping[str, str] | None = None,
        providers: Mapping[str, PiProviderAccess] | None = None,
        approve_project_files: bool = False,
        tools: Sequence[str] = ("read", "edit", "write"),
        **options,
    ) -> None:
        super().__init__(**options)
        if (
            not tools
            or isinstance(tools, str)
            or any(not _SELECTOR.fullmatch(tool) for tool in tools)
        ):
            raise ValueError("Pi requires an explicit list of valid tool names")
        self._models = {**DEFAULT_PI_MODEL_MAP, **(model_map or {})}
        self._providers = {**PI_PROVIDERS, **(providers or {})}
        self._approve_project_files = approve_project_files
        self._tools = tuple(tools)

    def _command(
        self, model: str, environment: Mapping[str, str]
    ) -> tuple[tuple[str, ...], str, Mapping[str, str]]:
        resolved = resolve_pi_model(model, self._models, self._providers)
        access = resolved["access"]
        key_name = access["keyEnv"]
        if not (key := environment.get(key_name)):
            raise ValueError(f"{key_name} is required for the selected Pi model")
        return (
            (
                "pi",
                "--mode",
                "json",
                "--no-session",
                "--offline",
                "--approve" if self._approve_project_files else "--no-approve",
                "--model",
                resolved["qualified"],
                "--tools",
                ",".join(self._tools),
            ),
            access["host"],
            {
                key_name: key,
                "PI_OFFLINE": "1",
                "PI_SKIP_VERSION_CHECK": "1",
                "PI_TELEMETRY": "0",
            },
        )
