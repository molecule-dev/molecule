"""Development sandboxes in an explicitly configured Fly Machines app."""

import asyncio
import base64
import json
import math
import os
import re
import shlex
from collections.abc import Callable
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.code_sandbox import (
    DirEntry,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    ProductionHostingCapabilities,
    SandboxConfig,
    SandboxStatus,
)

_APP = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_MACHINE = re.compile(r"[a-f0-9]{14}")
_REGION = re.compile(r"[a-z0-9]{3}")
_ENV = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_MANAGED = "molecule-sandbox.managed"
_PROJECT = "molecule-sandbox.projectId"
_ATTEMPT = "molecule-sandbox.createAttempt"
_MAX_BODY_BYTES = 8 * 1024 * 1024
_COMMAND_LIMIT = 15_000


class FlyMachinesError(RuntimeError):
    def __init__(self, status: int) -> None:
        super().__init__(f"Fly Machines request failed (HTTP {status})")
        self.status = status


def _metadata(machine: dict[str, Any]) -> dict[str, str]:
    config = machine.get("config")
    metadata = config.get("metadata") if isinstance(config, dict) else None
    return metadata if isinstance(metadata, dict) else {}


def _status(state: str) -> SandboxStatus:
    if state == "started":
        return "running"
    if state in ("suspended", "suspending"):
        return "sleeping"
    if state in (
        "creating",
        "starting",
        "restarting",
        "updating",
        "replacing",
        "migrated",
    ):
        return "creating"
    return "stopped"


class FlyMachinesSandbox:
    def __init__(
        self, provider: "FlyMachinesSandboxProvider", machine_id: str, state: str
    ) -> None:
        self._provider = provider
        self._path = provider.machine_path(machine_id)
        self.id = f"{provider.app}:{machine_id}"
        self.status = _status(state)
        self.preview_url = self.get_preview_url()
        self._gate = asyncio.Lock()

    def get_preview_url(self, port: int | None = None) -> str:
        if port is not None and port != self._provider.preview_port:
            raise ValueError("Fly Machines supports only the configured preview port")
        return f"https://{self._provider.app}.fly.dev"

    async def _transition(self, action: str, state: str) -> None:
        async with self._gate:
            await self._provider.request("POST", f"{self._path}/{action}")
            await self._provider.wait_for(self._path, state)
            self.status = _status(state)

    async def start(self) -> None:
        await self._transition("start", "started")

    async def stop(self) -> None:
        await self._transition("stop", "stopped")

    async def sleep(self) -> None:
        await self._transition("suspend", "suspended")

    async def wake(self) -> None:
        await self.start()

    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult:
        options = options or {}
        timeout = options.get("timeout", 30_000) / 1000
        if not 0 < timeout <= 60 or not math.isfinite(timeout):
            raise ValueError("Fly Machines command timeout must be in 1–60000 ms")
        environment = options.get("env", {})
        if any(not _ENV.fullmatch(key) for key in environment):
            raise ValueError("Invalid Fly command environment variable")
        if environment:
            assignments = [f"{key}={value}" for key, value in environment.items()]
            command = shlex.join(["env", *assignments, "/bin/sh", "-c", command])
        if cwd := options.get("cwd"):
            command = f"cd -- {shlex.quote(cwd)} && {command}"
        if len(command.encode()) > _COMMAND_LIMIT:
            raise ValueError("Fly Machines command exceeds the API size limit")
        async with self._gate:
            result = await self._provider.request(
                "POST",
                f"{self._path}/exec",
                body={
                    "command": ["/bin/sh", "-c", command],
                    "timeout": math.ceil(timeout),
                },
                timeout=timeout + 15,
            )
        if not (
            isinstance(result, dict)
            and isinstance(result.get("stdout"), str)
            and isinstance(result.get("stderr"), str)
            and type(result.get("exit_code")) is int
            and not any(
                "Unhandled rejection: Rejection(" in result[stream]
                for stream in ("stdout", "stderr")
            )
        ):
            raise RuntimeError("Fly Machines returned an invalid command result")
        return {
            "stdout": result["stdout"],
            "stderr": result["stderr"],
            "exitCode": result["exit_code"],
        }

    async def _file_command(self, command: str) -> str:
        result = await self.exec(command)
        if result["exitCode"]:
            raise RuntimeError("Fly Machines file operation failed")
        return result["stdout"]

    async def read_file_bytes(self, path: str) -> bytes:
        encoded = await self._file_command(f"base64 -- {shlex.quote(path)}")
        try:
            return base64.b64decode("".join(encoded.split()), validate=True)
        except ValueError:
            raise RuntimeError(
                "Fly Machines returned an invalid file payload"
            ) from None

    async def read_file(self, path: str) -> str:
        return (await self.read_file_bytes(path)).decode()

    async def write_file_bytes(self, path: str, content: bytes) -> None:
        # Fly limits each exec argument, so write to a sibling and publish by rename.
        directory, _, name = path.rpartition("/")
        if not name or name in {".", ".."}:
            raise ValueError("A file destination is required")
        temporary = f"{directory + '/' if '/' in path else './'}.molecule-{uuid4().hex}"
        quoted = shlex.quote(temporary)
        await self._file_command(f"(set -C; umask 077; : > {quoted})")
        try:
            for offset in range(0, len(content), 8000):
                part = base64.b64encode(content[offset : offset + 8000]).decode("ascii")
                await self._file_command(f"printf %s {part} | base64 -d >> {quoted}")
            await self._file_command(f"mv -fT -- {quoted} {shlex.quote(path)}")
        except (asyncio.CancelledError, RuntimeError, ValueError) as error:
            try:
                await self._file_command(f"rm -f -- {quoted}")
            except (RuntimeError, ValueError):
                error.add_note("Fly Machines could not remove the incomplete file")
            raise

    async def write_file(self, path: str, content: str) -> None:
        await self.write_file_bytes(path, content.encode())

    async def read_dir(self, path: str) -> list[DirEntry]:
        root = path if path.startswith("/") else f"./{path}"
        listing = await self._file_command(
            f"find {shlex.quote(root)} -mindepth 1 -maxdepth 1 -printf '%y\\0%f\\0'"
        )
        rows = listing.split("\0")
        if rows[-1] or len(rows) % 2 != 1:
            raise RuntimeError("Fly Machines returned an invalid directory listing")
        return [
            {"name": name, "type": "directory" if kind == "d" else "file"}
            for kind, name in zip(rows[:-1:2], rows[1::2], strict=True)
        ]

    async def delete_file(self, path: str) -> None:
        await self._file_command(f"rm -f -- {shlex.quote(path)}")

    def on_file_change(
        self, listener: Callable[[FileChangeEvent], None]
    ) -> Callable[[], None]:
        return lambda: None


class FlyMachinesSandboxProvider:
    name = "flyio"

    def __init__(
        self,
        *,
        app: str | None = None,
        token: str | None = None,
        base_url: str = "https://api.machines.dev/v1",
        region: str = "iad",
        base_image: str | None = None,
        preview_port: int = 5173,
        public_service: bool = True,
    ) -> None:
        if not _REGION.fullmatch(region):
            raise ValueError("Invalid Fly Machines region")
        if type(preview_port) is not int or not 1 <= preview_port <= 65535:
            raise ValueError("Invalid Fly Machines preview port")
        parsed = urlsplit(validate_services_url(base_url))
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError(
                "The Fly Machines API URL must be a plain HTTP(S) endpoint"
            )
        self._app = app
        self._token = token
        self._base = validate_services_url(base_url).rstrip("/")
        self._region = region
        self._image = base_image
        self._public = public_service
        self.hosting_capabilities: ProductionHostingCapabilities = {
            "longLived": True,
            "routable": public_service,
        }
        self.preview_port = preview_port

    @property
    def app(self) -> str:
        app = self._app or os.getenv("FLY_SANDBOX_APP")
        if not app or not _APP.fullmatch(app):
            raise ValueError("A valid FLY_SANDBOX_APP is required")
        self._app = app
        return app

    @property
    def _machines(self) -> str:
        return f"/apps/{self.app}/machines"

    def machine_path(self, machine_id: str) -> str:
        if not _MACHINE.fullmatch(machine_id):
            raise ValueError("Invalid Fly Machines identity")
        return f"{self._machines}/{machine_id}"

    async def request(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        params: dict[str, str] | None = None,
        timeout: float = 40,
        missing: bool = False,
    ) -> Any:
        token = self._token
        if token is None:
            token = os.getenv("FLY_API_TOKEN") or os.getenv("FLY_ACCESS_TOKEN")
        if not token:
            raise ValueError("FLY_API_TOKEN or FLY_ACCESS_TOKEN is required")
        try:
            async with (
                httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client,
                client.stream(
                    method,
                    self._base + path,
                    json=body,
                    params=params,
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/json",
                    },
                ) as response,
            ):
                if missing and response.status_code == 404:
                    return None
                if not response.is_success:
                    raise FlyMachinesError(response.status_code)
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > _MAX_BODY_BYTES:
                        raise RuntimeError(
                            "Fly Machines response exceeds the size limit"
                        )
                    data.extend(chunk)
        except httpx.HTTPError:
            raise RuntimeError("Fly Machines network request failed") from None
        if not data or path.endswith("/wait"):
            return None
        try:
            return json.loads(data)
        except ValueError:
            raise RuntimeError(
                "Fly Machines returned an invalid JSON response"
            ) from None

    async def wait_for(self, path: str, state: str) -> None:
        await self.request(
            "GET", f"{path}/wait", params={"state": state, "timeout": "30"}
        )

    def _handle(self, machine: object) -> FlyMachinesSandbox:
        if not isinstance(machine, dict):
            raise TypeError("Fly Machines returned an invalid machine record")
        machine_id = machine.get("id")
        state = machine.get("state")
        if not isinstance(machine_id, str) or not isinstance(state, str):
            raise TypeError("Fly Machines returned an incomplete machine record")
        return FlyMachinesSandbox(self, machine_id, state)

    async def create(self, config: SandboxConfig) -> FlyMachinesSandbox:
        if (
            config.get("templateId")
            or config.get("volumeName")
            or config.get("volumeMountPath")
            or config.get("selfDeliveredEnv")
        ):
            raise ValueError(
                "Fly Machines templates, volumes and self-delivered environment are unavailable"
            )
        if config.get("publishPorts") not in (None, [], [self.preview_port]):
            raise ValueError("Fly Machines supports only the configured preview port")
        region = config.get("region", self._region)
        if not _REGION.fullmatch(region):
            raise ValueError("Invalid Fly Machines region")
        resources = config.get("resources")
        guest = {"cpus": 1, "cpu_kind": "shared", "memory_mb": 1024}
        if resources:
            if (
                not math.isfinite(resources["cpu"])
                or resources["cpu"] < 1
                or not float(resources["cpu"]).is_integer()
                or resources["memoryMB"] <= 0
            ):
                raise ValueError("Fly Machines requires whole CPUs and positive memory")
            guest = {
                "cpus": int(resources["cpu"]),
                "cpu_kind": resources.get("cpuKind", "shared"),
                "memory_mb": resources["memoryMB"],
            }
        attempt = str(uuid4())
        metadata = {
            **config.get("labels", {}),
            _MANAGED: "true",
            _PROJECT: config["projectId"],
            _ATTEMPT: attempt,
        }
        machine: dict[str, Any] = {
            "image": config.get("image")
            or self._image
            or os.getenv("FLY_SANDBOX_IMAGE")
            or "registry.fly.io/molecule-sandbox:latest",
            "env": dict(config.get("env", {})),
            "metadata": metadata,
            "guest": guest,
            "restart": {"policy": config.get("restartPolicy", "no")},
            "auto_destroy": False,
        }
        if command := config.get("command"):
            machine["init"] = {"exec": command}
        if self._public:
            machine["services"] = [
                {
                    "protocol": "tcp",
                    "internal_port": self.preview_port,
                    "ports": [
                        {"port": 80, "handlers": ["http"], "force_https": True},
                        {"port": 443, "handlers": ["tls", "http"]},
                    ],
                    "autostart": True,
                    "autostop": config.get("idleAction", "off"),
                    "min_machines_running": 0,
                }
            ]
        created = self._handle(
            await self.request(
                "POST",
                self._machines,
                body={"name": attempt, "region": region, "config": machine},
            )
        )
        if created.status != "running":
            try:
                await self.wait_for(created._path, "started")
            except (asyncio.CancelledError, RuntimeError, ValueError) as error:
                try:
                    await self.destroy(created.id)
                except (RuntimeError, TypeError, ValueError):
                    error.add_note(
                        "Fly Machines could not verify cleanup of the new machine"
                    )
                raise
            created.status = "running"
        return created

    def _path_for_id(self, sandbox_id: str) -> str | None:
        app, _, machine_id = sandbox_id.partition(":")
        if app != self.app or not _MACHINE.fullmatch(machine_id):
            return None
        return self.machine_path(machine_id)

    async def get(self, sandbox_id: str) -> FlyMachinesSandbox | None:
        path = self._path_for_id(sandbox_id)
        if path is None:
            return None
        machine = await self.request("GET", path, missing=True)
        if machine is None:
            return None
        if not isinstance(machine, dict):
            raise TypeError("Fly Machines returned an invalid machine record")
        if (
            machine.get("state") == "destroyed"
            or _metadata(machine).get(_MANAGED) != "true"
        ):
            return None
        handle = self._handle(machine)
        if handle.id != sandbox_id:
            raise RuntimeError("Fly Machines returned a different machine identity")
        return handle

    async def list(self, user_id: str) -> list[FlyMachinesSandbox]:
        rows = await self.request("GET", self._machines, missing=True)
        if rows is None:
            return []
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise RuntimeError("Fly Machines returned an invalid machine listing")
        return [
            self._handle(row)
            for row in rows
            if row.get("state") != "destroyed"
            and _metadata(row).get(_MANAGED) == "true"
        ]

    async def destroy(self, sandbox_id: str) -> None:
        if owned := await self.get(sandbox_id):
            await self.request(
                "DELETE", owned._path, params={"force": "true"}, missing=True
            )
