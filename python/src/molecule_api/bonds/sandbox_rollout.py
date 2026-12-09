"""Grow-then-shrink deployment over a bonded code sandbox provider."""

import asyncio
import math
from collections.abc import Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from molecule_api.code_sandbox import Sandbox, SandboxProvider
from molecule_api.deploy_rollout import RolloutInstance

DEFAULT_SANDBOX_READINESS_TIMEOUT_MS = 120_000
DEFAULT_SANDBOX_READINESS_POLL_MS = 2_000


class SandboxInstance(RolloutInstance):
    sandbox: Sandbox | None


def sigterm_node_processes_command(drain_ms: int) -> str:
    """Signal the sandbox's Node runtime by process name and wait for it to drain."""
    seconds = max(1, math.ceil(drain_ms / 1000))
    return f"""for proc in /proc/[0-9]*/comm; do
    IFS= read -r executable < "$proc" || continue
    case "$executable" in
      node|nodejs)
        pid=${{proc%/comm}}
        kill -TERM "${{pid#/proc/}}" 2>/dev/null || :
        ;;
    esac
 done
 end=$(( $(date +%s) + {seconds} ))
 while [ "$(date +%s)" -lt "$end" ]; do
    alive=0
    for proc in /proc/[0-9]*/comm; do
        IFS= read -r executable < "$proc" || continue
        case "$executable" in node|nodejs) alive=1;; esac
    done
    [ "$alive" -eq 0 ] && break
    sleep 1
 done
 exit 0"""


async def probe_sandbox_readiness(
    instance: SandboxInstance,
    timeout_ms: float = 5000,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> bool:
    route = instance.get("upstreamUrl", "").rstrip("/")
    timeout = max(1, timeout_ms) / 1000
    try:
        parsed = urlsplit(route)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.query
            or parsed.fragment
            or parsed.username
        ):
            return False
        async with httpx.AsyncClient(
            timeout=timeout,
            follow_redirects=False,
            trust_env=False,
            transport=transport,
        ) as client:
            for path in ("/health/ready", "/health"):
                async with (
                    asyncio.timeout(timeout),
                    client.stream("GET", route + path) as response,
                ):
                    if response.is_success:
                        return True
                    if path != "/health/ready" or response.status_code not in {
                        404,
                        405,
                    }:
                        return False
    except (httpx.HTTPError, TimeoutError, ValueError):
        return False
    return False


class SandboxInstances:
    def __init__(
        self,
        provider: SandboxProvider,
        *,
        launch: Callable[[int], Awaitable[tuple[Sandbox, str]]],
        wait_ready: Callable[[SandboxInstance], Awaitable[bool]] | None = None,
        readiness_probe: Callable[
            [SandboxInstance], Awaitable[bool]
        ] = probe_sandbox_readiness,
        readiness_timeout_ms: float = DEFAULT_SANDBOX_READINESS_TIMEOUT_MS,
        readiness_poll_ms: float = DEFAULT_SANDBOX_READINESS_POLL_MS,
        drain_command: str | Callable[[int], str] = sigterm_node_processes_command,
        join: Callable[[SandboxInstance], Awaitable[None]] | None = None,
        leave: Callable[[SandboxInstance], Awaitable[None]] | None = None,
        list_instances: Callable[[], Awaitable[list[SandboxInstance]]] | None = None,
    ) -> None:
        self.name = f"sandbox:{getattr(provider, 'name', type(provider).__name__)}"
        self.provider = provider
        self._launch = launch
        self._wait_ready = wait_ready
        self._probe = readiness_probe
        self._readiness_timeout = readiness_timeout_ms
        self._readiness_poll = max(1, readiness_poll_ms) / 1000
        self._drain_command = drain_command
        self._join = join
        self._leave = leave
        if list_instances is not None:
            self.list = list_instances

    async def create(self, index: int) -> SandboxInstance:
        sandbox, url = await self._launch(index)
        return {"id": sandbox.id, "sandbox": sandbox, "upstreamUrl": url}

    async def wait_ready(
        self, instance: SandboxInstance, timeout_ms: int | None = None
    ) -> bool:
        budget = (
            max(1, self._readiness_timeout if timeout_ms is None else timeout_ms) / 1000
        )
        try:
            async with asyncio.timeout(budget):
                if self._wait_ready is not None:
                    return await self._wait_ready(instance)
                while not await self.is_serving(instance):
                    await asyncio.sleep(self._readiness_poll)
                return True
        except TimeoutError:
            return False

    async def is_serving(self, instance: SandboxInstance) -> bool:
        return await self._probe(instance)

    async def join(self, instance: SandboxInstance) -> None:
        if self._join is not None:
            await self._join(instance)

    async def leave(self, instance: SandboxInstance) -> None:
        if self._leave is not None:
            await self._leave(instance)

    async def drain(self, instance: SandboxInstance, drain_ms: int) -> None:
        sandbox = instance["sandbox"]
        if drain_ms <= 0 or sandbox is None:
            return
        command = (
            self._drain_command(drain_ms)
            if callable(self._drain_command)
            else self._drain_command
        )
        async with asyncio.timeout(drain_ms / 1000):
            result = await sandbox.exec(command, {"timeout": drain_ms})
        if result["exitCode"]:
            raise RuntimeError(
                f"The sandbox drain command failed (exit {result['exitCode']})"
            )

    async def destroy(self, instance: SandboxInstance) -> None:
        await self.provider.destroy(instance["id"])
