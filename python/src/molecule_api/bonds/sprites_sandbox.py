"""Fly Sprites control plane, files, and framed command execution."""

import asyncio
import logging
import math
import os
import re
from collections.abc import AsyncIterable, Callable, Mapping, Sequence
from importlib.resources import files
from shlex import quote as shell_quote
from time import monotonic
from typing import Any, Literal, NotRequired, TypedDict
from urllib.parse import quote, urlencode
from uuid import uuid4

import httpx

from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.sandbox_archive import read_safe_import
from molecule_api.code_sandbox import (
    DirEntry,
    EgressVerdict,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    SandboxConfig,
    SandboxStatus,
)

_NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
_ENV = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]*")
_HOST = re.compile(r"(?:[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.)+[a-zA-Z0-9][a-zA-Z0-9-]{0,62}")
_LIMIT = 16 * 1024 * 1024
_IMPORT_LIMIT = 64 * 1024 * 1024
_LOGGER = logging.getLogger(__name__)
SPRITES_ACCESS_SHIM_PATH = "/etc/mol/sprites-access-shim.cjs"
SPRITES_ACCESS_SHIM_SOURCE = (
    files(__package__).joinpath("sprites_access_shim.cjs").read_text()
)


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


def render_platform_env(env: Mapping[str, str]) -> str:
    """Render single-quoted environment assignments for the sandbox launcher."""
    lines = []
    for name, value in env.items():
        if not _ENV.fullmatch(name):
            raise ValueError(
                f'Invalid environment variable name "{name}" — must match [A-Za-z_][A-Za-z0-9_]*.'
            )
        escaped = value.replace("\r", "").replace("\n", "").replace("'", "'\"'\"'")
        lines.append(f"export {name}='{escaped}'")
    return "\n".join(lines) + "\n"


class ServiceSpec(TypedDict):
    name: str
    cmd: str
    args: list[str]
    dir: NotRequired[str]
    env: NotRequired[Mapping[str, str]]
    httpPort: NotRequired[int]


async def ensure_service(sprite: "SpritesSandbox", spec: ServiceSpec) -> None:
    """Reconcile a Sprite service and confirm the remote definition took effect."""
    name = spec["name"]
    if not _NAME.fullmatch(name):
        raise ValueError("Sprite service name is not a valid DNS label")
    root = sprite._provider.endpoint(sprite.id) + "/services/" + quote(name, safe="")
    expected = {
        key: value
        for key, value in spec.items()
        if key in {"cmd", "args", "dir", "env"}
    }
    if "httpPort" in spec:
        expected["http_port"] = spec["httpPort"]

    async def inspect() -> dict[str, object] | None:
        try:
            return (await sprite._provider.request("GET", root)).json()
        except SpritesApiError as error:
            if error.status == 404:
                return None
            raise

    def matches(registered: Mapping[str, object] | None) -> bool:
        return (
            registered is not None
            and all(registered.get(key, "") == value for key, value in expected.items())
            and (registered.get("dir") or "") == spec.get("dir", "")
        )

    registered = await inspect()
    if not matches(registered):
        if registered is not None:
            for method, path in (("POST", root + "/stop"), ("DELETE", root)):
                try:
                    await sprite._provider.request(method, path)
                except SpritesApiError as error:
                    if error.status not in {404, 409}:
                        raise
        await sprite._provider.request("PUT", root, json=expected)
    if not matches(await inspect()):
        raise RuntimeError(f'Service "{name}" did not take the requested definition.')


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
        return await self._exec_file(("sh", "-c", command), options)

    async def _exec_file(
        self,
        argv: Sequence[str],
        options: ExecOptions | None = None,
        *,
        stdin: bytes | None = None,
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
        params = [("cmd", value) for value in argv]
        params.extend([("path", argv[0]), ("stdin", "true")])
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
                if stdin is not None:
                    for offset in range(0, len(stdin), 65536):
                        await socket.send(b"\x00" + stdin[offset : offset + 65536])
                    await socket.send(b"\x04")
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
        return (await self.read_file_bytes(path)).decode(errors="replace")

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

    async def import_files(self, path: str, archive: AsyncIterable[bytes]) -> None:
        if not path or "\x00" in path or path.startswith("-"):
            raise ValueError("Invalid Sprite archive destination")
        data = await read_safe_import(archive, _IMPORT_LIMIT)
        temporary = f"/tmp/mol-import-{uuid4().hex}.tar"
        await self.write_file_bytes(temporary, data)
        try:
            target = shell_quote(path)
            result = await self.exec(
                f"mkdir -p -- {target} && tar -xf {temporary} -C {target} "
                "--no-same-owner --no-same-permissions",
                {"timeout": 55_000},
            )
            if result["exitCode"]:
                raise RuntimeError("Extracting the Sprite import archive failed")
        finally:
            try:
                await self.delete_file(temporary)
            except (SpritesApiError, RuntimeError) as error:
                _LOGGER.warning(
                    "Sprite import cleanup failed (%s)", type(error).__name__
                )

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
        egress_propagation_ms: float = 30_000,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        if not _NAME.fullmatch(name_prefix):
            raise ValueError("Sprite provider prefix must be a lowercase DNS label")
        if url_auth not in ("public", "sprite"):
            raise ValueError("Sprite preview auth must be public or sprite")
        if not 0 <= egress_propagation_ms < math.inf:
            raise ValueError(
                "Sprite policy propagation timeout must be nonnegative and finite"
            )
        self._token = token
        self._base = validate_services_url(
            base_url or os.getenv("SPRITES_API_URL") or "https://api.sprites.dev"
        ).rstrip("/")
        self._prefix = name_prefix
        self._url_auth = url_auth
        self._network_rules = tuple(default_network_rules)
        self._vite_hosts = (".sprites.app", *extra_vite_allowed_hosts)
        self._egress_propagation = egress_propagation_ms / 1000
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
        name = sprite_name_for(self._prefix, config["projectId"])
        body: dict[str, object] = {
            "name": name,
            "url_settings": {"auth": self._url_auth},
            "wait_for_capacity": True,
        }
        if "env" in config:
            body["environment"] = env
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
        sandbox = SpritesSandbox(
            self, {**data, "name": name, "status": data.get("status", "running")}
        )
        try:
            node_options = env.get("NODE_OPTIONS", "").strip()
            if SPRITES_ACCESS_SHIM_PATH not in node_options:
                node_options = (
                    node_options + f" --require {SPRITES_ACCESS_SHIM_PATH}"
                ).strip()
            platform_env = {
                **env,
                "VITE_ALLOWED_HOSTS": ",".join(self._vite_hosts),
                "NODE_OPTIONS": node_options,
            }
            await sandbox.write_file(
                SPRITES_ACCESS_SHIM_PATH, SPRITES_ACCESS_SHIM_SOURCE
            )
            result = await sandbox._exec_file(
                (
                    "sh",
                    "-c",
                    "umask 077 && mkdir -p /etc/mol && cat > /etc/mol/env && chmod 600 /etc/mol/env",
                ),
                stdin=render_platform_env(platform_env).encode(),
            )
            if result["exitCode"]:
                raise RuntimeError("Writing the Sprite platform environment failed")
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
        return sandbox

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

    async def verify_egress(self) -> EgressVerdict:
        """Classify configured egress using positive and negative observations."""
        label = "egress-probe-" + uuid4().hex[:10]
        name = self._prefix + label
        if len(name) > 63:
            return {
                "state": "inconclusive",
                "detail": "Sprite prefix is too long for the probe",
            }
        allowed = next(
            (
                rule["domain"]
                for rule in self._network_rules
                if rule.get("action") == "allow"
                and isinstance(rule.get("domain"), str)
                and _HOST.fullmatch(rule["domain"])
            ),
            None,
        )
        canary = "example.com"
        if any(
            rule.get("action") == "allow"
            and str(rule.get("domain", "")).lower().rstrip(".")
            in {canary, "*", "*.com"}
            for rule in self._network_rules
        ):
            return {
                "state": "inconclusive",
                "detail": "Sprite egress canary is allowlisted",
            }
        created = False
        try:
            await self.request(
                "POST",
                self.endpoint(),
                timeout=120,
                json={
                    "name": name,
                    "url_settings": {"auth": "sprite"},
                    "wait_for_capacity": True,
                },
            )
            created = True
            sprite = SpritesSandbox(self, {"name": name})
            if self._network_rules:
                await self.request(
                    "POST",
                    self.endpoint(name) + "/policy/network",
                    json={"rules": self._network_rules},
                )

            async def reachable(host: str) -> bool:
                result = await sprite._exec_file(
                    ("curl", "-sI", "--max-time", "8", "https://" + host),
                    {"timeout": 13_000},
                )
                if result["exitCode"] == 127:
                    raise RuntimeError("Sprite egress probe executable unavailable")
                return result["exitCode"] == 0

            canary_reachable = await reachable(canary)
            deadline = monotonic() + self._egress_propagation
            while allowed and canary_reachable and monotonic() < deadline:
                await asyncio.sleep(min(3, max(0, deadline - monotonic())))
                canary_reachable = await reachable(canary)
            if canary_reachable:
                return {
                    "state": "open",
                    "detail": f"The Sprite reached the egress canary {canary}.",
                    "remediation": "Configure a Sprite network allowlist and check its propagation.",
                }
            if allowed and await reachable(allowed):
                return {
                    "state": "filtered",
                    "detail": f"The allowlisted target {allowed} connected and the canary was denied.",
                }
            return {
                "state": "inconclusive",
                "detail": "The Sprite egress canary failed and there was no reachable allowlisted target.",
            }
        except (SpritesApiError, ValueError, RuntimeError) as error:
            return {
                "state": "inconclusive",
                "detail": f"The Sprite egress probe failed ({type(error).__name__}).",
                "remediation": "Check the Sprite organization's permissions and capacity.",
            }
        finally:
            if created:
                try:
                    await self.destroy(name)
                except (SpritesApiError, RuntimeError) as error:
                    _LOGGER.warning(
                        "Sprite probe cleanup failed (%s)", type(error).__name__
                    )
