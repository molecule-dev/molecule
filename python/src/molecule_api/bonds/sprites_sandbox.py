"""Fly Sprites control plane, files, and framed command execution."""

import asyncio
import math
import os
import re
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal
from urllib.parse import quote, urlencode

import httpx

from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.code_sandbox import (
    DirEntry,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    SandboxConfig,
    SandboxStatus,
)

_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
_ENV = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]*")
_LIMIT = 16 * 1024 * 1024


class SpritesApiError(RuntimeError):
    def __init__(self, operation: str, status: int) -> None:
        super().__init__(f"Fly Sprites {operation} failed (HTTP {status})")
        self.status = status


def map_sprite_status(status: str | None) -> SandboxStatus:
    if status and status.lower() == "running":
        return "running"
    if status and status.lower() == "warm":
        return "sleeping"
    if status and status.lower() == "cold":
        return "stopped"
    return "creating"


def sprite_name_for(prefix: str, project_id: str) -> str:
    value = re.sub(r"[^a-z0-9-]+", "-", project_id.lower()).strip("-")
    if not value:
        raise ValueError("Project id does not produce a valid Sprite name")
    return (prefix + value)[:63]


class SpritesSandbox:
    def __init__(
        self, provider: "SpritesSandboxProvider", record: Mapping[str, Any]
    ) -> None:
        self._provider = provider
        self.id = record["name"]
        self.status = map_sprite_status(record.get("status"))
        self.preview_url = str(record.get("url") or "")

    def get_preview_url(self, port: int | None = None) -> str:
        return self.preview_url

    async def start(self) -> None:
        """A Sprite wakes on its next request."""

    async def stop(self) -> None:
        """Idle shutdown belongs to the Sprites service."""

    async def sleep(self) -> None:
        """Idle shutdown belongs to the Sprites service."""

    async def wake(self) -> None:
        """A Sprite wakes on its next request."""

    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult:
        try:
            from websockets.asyncio.client import connect
            from websockets.exceptions import WebSocketException
        except ImportError:
            raise RuntimeError(
                "Fly Sprites commands require the code-sandbox-flyio-sprites extra"
            ) from None
        options = options or {}
        seconds = options.get("timeout", self._provider.request_timeout * 1000) / 1000
        if not 0 < seconds < math.inf:
            raise ValueError("Sprite command timeout must be positive and finite")
        env = options.get("env", {})
        if any(not _ENV.fullmatch(name) for name in env):
            raise ValueError("Invalid Sprite environment variable name")
        params = [("cmd", value) for value in ("sh", "-c", command)]
        params.extend([("path", "sh"), ("stdin", "true")])
        if cwd := options.get("cwd"):
            params.append(("dir", cwd))
        params.extend(("env", f"{name}={value}") for name, value in env.items())
        endpoint = self._provider.endpoint(self.id) + "/exec?" + urlencode(params)
        address = "ws" + endpoint.removeprefix("http")
        output, error = bytearray(), bytearray()
        try:
            async with (
                asyncio.timeout(seconds),
                connect(
                    address,
                    additional_headers=self._provider.headers(),
                    max_size=_LIMIT,
                ) as socket,
            ):
                async for frame in socket:
                    if isinstance(frame, str) or not frame:
                        continue
                    channel = frame[0]
                    if channel == 3 and len(frame) == 2:
                        return {
                            "stdout": output.decode(errors="replace"),
                            "stderr": error.decode(errors="replace"),
                            "exitCode": frame[1],
                        }
                    if channel not in (1, 2):
                        raise RuntimeError(
                            "Sprites command returned an invalid stream frame"
                        )
                    buffer = output if channel == 1 else error
                    if len(buffer) + len(frame) - 1 > _LIMIT:
                        raise RuntimeError(
                            "Sprites command output exceeds the response limit"
                        )
                    buffer.extend(frame[1:])
        except (OSError, TimeoutError, WebSocketException):
            raise RuntimeError(
                "Sprites command connection failed or timed out"
            ) from None
        raise RuntimeError("Sprites command did not return an exit status")

    async def _file(
        self, method: str, op: str, path: str, **kwargs: Any
    ) -> httpx.Response:
        params = {"workingDir": "/", "path": path}
        if method == "PUT":
            params["mkdirParents"] = "true"
        return await self._provider.request(
            method,
            self._provider.endpoint(self.id) + "/fs/" + op,
            params=params,
            **kwargs,
        )

    async def read_file(self, path: str) -> str:
        return (await self.read_file_bytes(path)).decode()

    async def read_file_bytes(self, path: str) -> bytes:
        return (await self._file("GET", "read", path)).content

    async def write_file(self, path: str, content: str) -> None:
        await self.write_file_bytes(path, content.encode())

    async def write_file_bytes(self, path: str, content: bytes) -> None:
        await self._file(
            "PUT",
            "write",
            path,
            content=content,
            headers={"Content-Type": "application/octet-stream"},
        )

    async def read_dir(self, path: str) -> list[DirEntry]:
        response = (await self._file("GET", "list", path)).json()
        return [
            {"name": item["name"], "type": "directory" if item.get("isDir") else "file"}
            for item in response["entries"]
        ]

    async def delete_file(self, path: str) -> None:
        await self._file("DELETE", "delete", path)

    def on_file_change(
        self, listener: Callable[[FileChangeEvent], None]
    ) -> Callable[[], None]:
        return _unsubscribe

    async def set_resources(self, resources: Mapping[str, int]) -> None:
        if resources.keys() - {"memoryMB"}:
            raise ValueError("Sprites resource policy only updates the memory ceiling")
        if "memoryMB" in resources:
            ceiling = resources["memoryMB"]
            if type(ceiling) is not int or ceiling <= 0:
                raise ValueError("Sprite memory limit must be a positive integer")
            await self._provider.request(
                "POST",
                self._provider.endpoint(self.id) + "/policy/resources",
                json={"memory": {"limit_mb": ceiling}},
            )


def _unsubscribe() -> None:
    return None


class SpritesSandboxProvider:
    name = "flyio-sprites"

    def __init__(
        self,
        *,
        token: str | None = None,
        base_url: str | None = None,
        name_prefix: str = "mol-",
        url_auth: Literal["public", "sprite"] = "public",
        request_timeout_ms: float = 30_000,
        default_network_rules: Sequence[Mapping[str, object]] = (),
        extra_vite_allowed_hosts: Sequence[str] = (),
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not _NAME.fullmatch(name_prefix):
            raise ValueError("Sprite provider prefix must be a lowercase DNS label")
        if url_auth not in ("public", "sprite"):
            raise ValueError("Sprite preview auth must be public or sprite")
        self._token = token
        self._base = validate_services_url(
            base_url or os.getenv("SPRITES_API_URL") or "https://api.sprites.dev"
        ).rstrip("/")
        self._prefix = name_prefix
        self._url_auth = url_auth
        self._network_rules = tuple(default_network_rules)
        self._vite_hosts = (".sprites.app", *extra_vite_allowed_hosts)
        self.request_timeout = request_timeout_ms / 1000
        self._client = client

    def headers(self) -> dict[str, str]:
        key = self._token if self._token is not None else os.getenv("SPRITE_TOKEN")
        if not key:
            raise ValueError("SPRITE_TOKEN is required for the Fly Sprites provider")
        return {"Authorization": f"Bearer {key}"}

    def endpoint(self, name: str | None = None) -> str:
        root = self._base + "/v1/sprites"
        if name is not None:
            if not name.startswith(self._prefix) or not _NAME.fullmatch(name):
                raise ValueError(
                    "Sprite name is outside the configured provider prefix"
                )
            return root + "/" + quote(name, safe="")
        return root

    async def request(
        self,
        method: str,
        url: str,
        *,
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
        **options: Any,
    ) -> httpx.Response:
        outgoing = {**self.headers(), **(headers or {})}
        limit = timeout or self.request_timeout
        try:
            if self._client is not None:
                response = await self._client.request(
                    method, url, headers=outgoing, timeout=limit, **options
                )
            else:
                async with httpx.AsyncClient(timeout=limit) as client:
                    response = await client.request(
                        method, url, headers=outgoing, **options
                    )
        except httpx.HTTPError:
            raise RuntimeError("Fly Sprites network request failed") from None
        if not response.is_success:
            raise SpritesApiError(method, response.status_code)
        if len(response.content) > _LIMIT:
            raise RuntimeError("Fly Sprites response exceeds the size limit")
        return response

    async def create(self, config: SandboxConfig) -> SpritesSandbox:
        if config.get("templateId"):
            raise ValueError("Fly Sprites checkpoints cannot seed a different Sprite")
        env = dict(config.get("env", {}))
        if any(not _ENV.fullmatch(name) for name in env):
            raise ValueError("Invalid Sprite environment variable name")
        vite = env.get("VITE_ALLOWED_HOSTS", "")
        env["VITE_ALLOWED_HOSTS"] = ",".join(
            dict.fromkeys((*self._vite_hosts, *vite.split(",")))
        ).rstrip(",")
        name = sprite_name_for(self._prefix, config["projectId"])
        body: dict[str, object] = {
            "name": name,
            "environment": env,
            "url_settings": {"auth": self._url_auth},
            "wait_for_capacity": True,
        }
        if resources := config.get("resources"):
            spec = {"cpus": resources["cpu"], "ram_mb": resources["memoryMB"]}
            if disk := resources.get("diskMB"):
                spec["storage_gb"] = max(1, math.ceil(disk / 1024))
            body["config"] = spec
        adopted = False
        try:
            data = (
                await self.request("POST", self.endpoint(), timeout=120, json=body)
            ).json()
        except SpritesApiError as error:
            if error.status != 409:
                raise
            adopted = True
            data = (await self.request("GET", self.endpoint(name))).json()
        try:
            if self._network_rules:
                await self.request(
                    "POST",
                    self.endpoint(name) + "/policy/network",
                    json={"rules": self._network_rules},
                )
        except (SpritesApiError, RuntimeError):
            if not adopted:
                await self.destroy(name)
            raise
        return SpritesSandbox(
            self, {**data, "name": name, "status": data.get("status", "running")}
        )

    async def get(self, sandbox_id: str) -> SpritesSandbox | None:
        try:
            data = (await self.request("GET", self.endpoint(sandbox_id))).json()
        except SpritesApiError as error:
            if error.status == 404:
                return None
            raise
        return SpritesSandbox(self, data)

    async def list(self, user_id: str) -> list[SpritesSandbox]:
        params = {"prefix": self._prefix, "max_results": "50"}
        output: list[SpritesSandbox] = []
        seen = set()
        while True:
            data = (await self.request("GET", self.endpoint(), params=params)).json()
            output.extend(
                SpritesSandbox(self, row)
                for row in data.get("sprites", [])
                if row["name"].startswith(self._prefix)
            )
            continuation = (
                data.get("next_continuation_token") if data.get("has_more") else None
            )
            if not continuation:
                return output
            if continuation in seen:
                raise RuntimeError("Sprites listing returned a repeated paging token")
            seen.add(continuation)
            params["continuation_token"] = continuation

    async def destroy(self, sandbox_id: str) -> None:
        try:
            await self.request("DELETE", self.endpoint(sandbox_id))
        except SpritesApiError as error:
            if error.status != 404:
                raise
