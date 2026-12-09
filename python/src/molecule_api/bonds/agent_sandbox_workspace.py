"""Create and dispose an isolated authorized repository for one agent run."""

import asyncio
import logging
import re
import shlex
from collections.abc import Callable, Mapping
from time import monotonic
from urllib.parse import urlsplit
from uuid import uuid4

from molecule_api.bonds.agent_cli import AgentCliRequest, AgentCliResult
from molecule_api.code_sandbox import (
    ExecOptions,
    ExecResult,
    Sandbox,
    SandboxConfig,
    SandboxProvider,
)

RUNTIME_ALLOWED_HOSTS = (
    "github.com",
    "api.github.com",
    "codeload.github.com",
    "objects.githubusercontent.com",
    "registry.npmjs.org",
)
_CANARY = "example.com"
_HOST = re.compile(r"(?:[A-Za-z0-9][A-Za-z0-9-]{0,62}\.)+[A-Za-z0-9][A-Za-z0-9-]{0,62}")
_GITHUB_TOKEN = re.compile(r"(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}")
_LOGGER = logging.getLogger(__name__)


class ManagedSandboxAgentExecutor:
    """Run a pinned coding CLI after observing the sandbox's configured egress."""

    def __init__(self, get_provider: Callable[[], SandboxProvider]) -> None:
        self._get_provider = get_provider

    @staticmethod
    def _hosts(request: AgentCliRequest) -> tuple[str, ...]:
        repository = urlsplit(request.repository)
        if request.git_token and (
            repository.hostname != "github.com"
            or not _GITHUB_TOKEN.fullmatch(request.git_token)
        ):
            raise ValueError(
                "A GitHub credential can be used only for an authorized GitHub repository"
            )
        values = (
            request.api_host,
            repository.hostname or "",
            *RUNTIME_ALLOWED_HOSTS,
            *request.allowed_hosts,
        )
        hosts = tuple(dict.fromkeys(value.lower() for value in values))
        if (
            len(hosts) > 16
            or _CANARY in hosts
            or any(not _HOST.fullmatch(host) for host in hosts)
        ):
            raise ValueError(
                "Agent workspace egress needs a bounded list of distinct DNS hostnames"
            )
        return hosts

    @staticmethod
    async def _check_network(sandbox: Sandbox, hosts: tuple[str, ...]) -> None:
        apply = getattr(sandbox, "apply_network", None)
        if not callable(apply):
            raise TypeError("The workspace provider has no per-run egress policy")
        await apply(hosts)

        async def observe(host: str) -> int:
            result = await sandbox.exec(
                shlex.join(
                    (
                        "curl",
                        "-sI",
                        "-o",
                        "/dev/null",
                        "--max-time",
                        "8",
                        f"https://{host}/",
                    )
                ),
                {"timeout": 12_000},
            )
            return result["exitCode"]

        denied, *permitted = await asyncio.gather(
            observe(_CANARY), *(observe(host) for host in hosts)
        )
        if denied not in {5, 6, 7, 28, 35, 52, 55, 56} or any(
            code != 0 for code in permitted
        ):
            raise RuntimeError(
                "The agent workspace did not establish its required egress policy"
            )

    async def execute(self, request: AgentCliRequest) -> AgentCliResult:
        hosts = self._hosts(request)
        provider = self._get_provider()
        ephemeral = getattr(provider, "create_ephemeral", None)
        if not callable(ephemeral):
            raise TypeError(
                "The agent runtime requires a sandbox with a hard cleanup deadline"
            )
        deadline = monotonic() + request.timeout_ms / 1000
        sandbox: Sandbox | None = None
        try:
            config: SandboxConfig = {
                "projectId": "agent-run-" + uuid4().hex,
                "env": {},
                "labels": {"molecule.agent-run": "1"},
            }
            sandbox = await ephemeral(config, request.timeout_ms + 5000)
            await self._check_network(sandbox, hosts)
            return await self._run_workspace(sandbox, request, deadline)
        finally:
            if sandbox is not None:
                try:
                    await provider.destroy(sandbox.id)
                except Exception as error:  # noqa: BLE001 - retain failure without logging provider credentials
                    _LOGGER.warning(
                        "Agent workspace retirement failed (%s)", type(error).__name__
                    )
                    raise RuntimeError(
                        "The agent workspace could not be retired"
                    ) from None

    @staticmethod
    async def _run_workspace(
        sandbox: Sandbox, request: AgentCliRequest, deadline: float
    ) -> AgentCliResult:
        scratch = f"/tmp/molecule-agent-{uuid4().hex}"
        checkout = scratch + "/repo"
        prompt = scratch + "/prompt"
        helper = scratch + "/git-askpass"
        runtime = scratch + "/runtime"

        async def run(
            command: str,
            *,
            limit: float,
            cwd: str | None = None,
            env: Mapping[str, str] | None = None,
            check: bool = True,
        ) -> ExecResult:
            remaining = (deadline - monotonic()) * 1000
            if remaining <= 0:
                raise TimeoutError
            options: ExecOptions = {"timeout": min(remaining, limit)}
            if cwd is not None:
                options["cwd"] = cwd
            if env is not None:
                options["env"] = env
            result = await sandbox.exec(command, options)
            if check and result["exitCode"]:
                raise RuntimeError("An agent workspace preparation command failed")
            return result

        await run(f"umask 077 && mkdir -- {shlex.quote(scratch)}", limit=5000)
        git_env = {"GIT_TERMINAL_PROMPT": "0"}
        if request.git_token:
            script = (
                "#!/bin/sh\n"
                'case "$1" in Username*) printf %s x-access-token ;; '
                f"*) printf %s {shlex.quote(request.git_token)} ;; esac\n"
            )
            await sandbox.write_file(helper, script)
            await run(shlex.join(("chmod", "700", "--", helper)), limit=5000)
            git_env["GIT_ASKPASS"] = helper
        try:
            await run(
                shlex.join(
                    ("git", "clone", "--depth", "1", "--", request.repository, checkout)
                ),
                limit=180_000,
                env=git_env,
            )
            if branch := request.base_branch:
                await run(
                    shlex.join(
                        ("git", "fetch", "--depth", "1", "--", "origin", branch)
                    ),
                    limit=120_000,
                    cwd=checkout,
                    env=git_env,
                )
                await run(
                    "git checkout --detach FETCH_HEAD",
                    limit=30_000,
                    cwd=checkout,
                    env=git_env,
                )
        finally:
            if request.git_token:
                await sandbox.delete_file(helper)

        if request.argv[0] == "pi":
            await run(
                """node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)'""",
                limit=15_000,
            )
        install = [
            "npm",
            "install",
            "--prefix",
            runtime,
            "--no-audit",
            "--no-fund",
            "--save-exact",
        ]
        if request.argv[0] == "pi":
            install.append("--ignore-scripts")
        await run(shlex.join([*install, request.package]), limit=300_000)
        await sandbox.write_file(prompt, request.input)
        binary = runtime + "/node_modules/.bin/" + request.argv[0]
        command = shlex.join((binary, *request.argv[1:])) + " < " + shlex.quote(prompt)
        result = await run(
            command,
            limit=request.task_timeout_ms or request.timeout_ms,
            cwd=checkout,
            env=request.env,
            check=False,
        )
        stage = await run("git add -A && git diff --cached", limit=60_000, cwd=checkout)
        return AgentCliResult(
            result["exitCode"],
            result["stdout"],
            stage["stdout"],
            sandbox.id,
            result["stderr"],
        )
