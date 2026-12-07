"""Run the E2B sandbox lifecycle through the official asynchronous SDK."""

import asyncio
import math
import os
import re
from collections.abc import Callable, Sequence
from typing import Any

from molecule_api.code_sandbox import (
    DirEntry,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    HibernationOutcome,
    ProductionHostingCapabilities,
    SandboxConfig,
    SandboxStatus,
)

DEFAULT_PREVIEW_PORT = 5173
DEFAULT_TIMEOUT_MS = 3_600_000
_SANDBOX_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")


def _duration(value: float) -> int:
    if not 0 < value < math.inf:
        raise ValueError("E2B sandbox timeout must be positive and finite")
    return math.ceil(value / 1000)


def _port(port: int) -> int:
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("E2B preview port must be an integer in 1–65535")
    return port


def _id(value: str) -> str:
    if not _SANDBOX_ID.fullmatch(value):
        raise ValueError("Invalid E2B sandbox identifier")
    return value


class E2BSandbox:
    def __init__(self, provider: "E2BSandboxProvider", handle: Any) -> None:
        self._provider = provider
        self._handle = handle
        self.id = handle.sandbox_id
        self.status: SandboxStatus = "running"
        self._gate = asyncio.Lock()

    @property
    def preview_url(self) -> str:
        return self.get_preview_url()

    def get_preview_url(self, port: int | None = None) -> str:
        selected = self._provider.preview_port if port is None else _port(port)
        return f"https://{self._handle.get_host(selected)}"

    async def start(self) -> None:
        await self.wake()

    async def stop(self) -> None:
        await self.sleep()

    async def sleep(self) -> None:
        await self.hibernate()

    async def wake(self) -> None:
        await self.resume()

    async def hibernate(self) -> HibernationOutcome:
        async with self._gate:
            if self.status != "sleeping":
                paused = await self._handle.pause(mode="full", strict=True)
                if not paused:
                    raise RuntimeError("E2B did not pause the sandbox")
                self.status = "sleeping"
            return {"processesPreserved": True, "mechanism": "e2b-pause"}

    async def resume(self) -> HibernationOutcome:
        async with self._gate:
            self._handle = await self._provider._connect(self.id, extend=True)
            self.status = "running"
            return {"processesPreserved": True, "mechanism": "e2b-resume"}

    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult:
        options = options or {}
        timeout = options.get("timeout")
        seconds = timeout / 1000 if timeout is not None else 60
        if not 0 < seconds < math.inf:
            raise ValueError("E2B command timeout must be positive and finite")
        from e2b.sandbox_async.commands.command_handle import CommandExitException

        async with self._gate:
            try:
                command_handle = await self._handle.commands.run(
                    command,
                    cwd=options.get("cwd"),
                    envs=dict(options.get("env", {})),
                    timeout=seconds,
                    background=True,
                )
                result = await command_handle.wait()
            except CommandExitException as error:
                return {
                    "stdout": error.stdout,
                    "stderr": error.stderr,
                    "exitCode": error.exit_code,
                }
        return {
            "stdout": result.stdout,
            "stderr": result.stderr,
            "exitCode": result.exit_code,
        }

    async def read_file(self, path: str) -> str:
        async with self._gate:
            return str(await self._handle.files.read(path, format="text"))

    async def read_file_bytes(self, path: str) -> bytes:
        async with self._gate:
            return bytes(await self._handle.files.read(path, format="bytes"))

    async def write_file(self, path: str, content: str) -> None:
        async with self._gate:
            await self._handle.files.write(path, content)

    async def write_file_bytes(self, path: str, content: bytes) -> None:
        async with self._gate:
            await self._handle.files.write(path, content)

    async def read_dir(self, path: str) -> list[DirEntry]:
        async with self._gate:
            rows = await self._handle.files.list(path, depth=1)
        result: list[DirEntry] = []
        for row in rows:
            kind = getattr(row.type, "value", row.type)
            entry: DirEntry = {
                "name": row.name,
                "type": "directory" if kind in ("dir", "directory") else "file",
            }
            if isinstance(size := getattr(row, "size", None), int):
                entry["size"] = size
            if target := getattr(row, "symlink_target", None):
                entry["symlinkTarget"] = target
            result.append(entry)
        return result

    async def delete_file(self, path: str) -> None:
        async with self._gate:
            await self._handle.files.remove(path)

    def on_file_change(
        self, listener: Callable[[FileChangeEvent], None]
    ) -> Callable[[], None]:
        return _unsubscribe


def _unsubscribe() -> None:
    return None


class E2BSandboxProvider:
    name = "e2b"

    def __init__(
        self,
        *,
        api_key: str | None = None,
        template_id: str | None = None,
        default_preview_port: int = DEFAULT_PREVIEW_PORT,
        default_timeout_ms: float = DEFAULT_TIMEOUT_MS,
        default_allow_out: Sequence[str] = (),
        api_url: str | None = None,
        client: Any = None,
    ) -> None:
        self._api_key = api_key
        self._template = template_id
        self._api_url = api_url
        self._client = client
        self.preview_port = _port(default_preview_port)
        self.timeout = _duration(default_timeout_ms)
        self._allow_out = tuple(default_allow_out)
        self.hosting_capabilities: ProductionHostingCapabilities = {
            "longLived": False,
            "routable": False,
        }

    def _sdk(self) -> tuple[Any, dict[str, str]]:
        key = self._api_key if self._api_key is not None else os.getenv("E2B_API_KEY")
        if not key and self._client is None:
            raise ValueError("E2B_API_KEY is required for the E2B sandbox provider")
        options = {"api_key": key} if key else {}
        if base := self._api_url:
            options["api_url"] = base
        if self._client is not None:
            return self._client, options
        try:
            from e2b import AsyncSandbox
        except ImportError:
            raise RuntimeError(
                "E2B sandbox support requires the code-sandbox-e2b extra"
            ) from None
        return AsyncSandbox, options

    async def _connect(self, sandbox_id: str, *, extend: bool) -> Any:
        sdk, credentials = self._sdk()
        options: dict[str, Any] = {**credentials, "on_resume": "restore"}
        if extend:
            options["timeout"] = self.timeout
        return await sdk.connect(_id(sandbox_id), **options)

    async def create(self, config: SandboxConfig) -> E2BSandbox:
        sdk, credentials = self._sdk()
        template = (
            config.get("templateId")
            or self._template
            or os.getenv("E2B_TEMPLATE_ID")
            or "base"
        )
        options: dict[str, Any] = {
            **credentials,
            "timeout": self.timeout,
            "envs": dict(config.get("env", {})),
            "metadata": {"projectId": config["projectId"], **config.get("labels", {})},
            "lifecycle": {
                "on_timeout": {"action": "pause", "mode": "full"},
                "auto_resume": False,
            },
        }
        if volume := config.get("volumeName"):
            path = config.get("volumeMountPath")
            if not path or path == "/" or not path.startswith("/"):
                raise ValueError("E2B volumes require an explicit absolute mount path")
            options["volume_mounts"] = {path: volume}
        if self._allow_out:
            from e2b import ALL_TRAFFIC

            options["network"] = {
                "allow_out": list(self._allow_out),
                "deny_out": [ALL_TRAFFIC],
            }
        handle = await sdk.create(template, **options)
        return E2BSandbox(self, handle)

    async def get(self, sandbox_id: str) -> E2BSandbox | None:
        from e2b.exceptions import NotFoundException

        try:
            return E2BSandbox(self, await self._connect(sandbox_id, extend=True))
        except NotFoundException:
            return None

    async def list(self, user_id: str) -> list[E2BSandbox]:
        from e2b.exceptions import NotFoundException

        sdk, credentials = self._sdk()
        paginator = sdk.list(**credentials)
        semaphore = asyncio.Semaphore(16)

        async def connect(row: Any) -> E2BSandbox | None:
            if getattr(row.state, "value", row.state) != "running":
                return None
            if user_id and row.metadata.get("userId") != user_id:
                return None
            async with semaphore:
                try:
                    return E2BSandbox(
                        self, await self._connect(row.sandbox_id, extend=False)
                    )
                except NotFoundException:
                    return None

        results: list[E2BSandbox] = []
        while paginator.has_next:
            rows = await paginator.next_items()
            results.extend(
                handle
                for handle in await asyncio.gather(*(connect(row) for row in rows))
                if handle is not None
            )
        return results

    async def destroy(self, sandbox_id: str) -> None:
        from e2b.exceptions import NotFoundException

        sdk, credentials = self._sdk()
        try:
            await sdk.kill(_id(sandbox_id), **credentials)
        except NotFoundException:
            return
