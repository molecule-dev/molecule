"""Docker-backed development sandboxes with scoped containers and named volumes."""

from __future__ import annotations

import asyncio
import io
import ipaddress
import json
import logging
import math
import os
import re
import tarfile
from collections.abc import (
    AsyncIterable,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import suppress
from pathlib import Path, PurePosixPath
from typing import Any, ClassVar, cast
from urllib.parse import quote, unquote, urlsplit
from uuid import uuid4

from molecule_api.bonds.docker_egress import verify_docker_egress
from molecule_api.bonds.docker_sandbox_engine import (
    DockerSandboxError,
    SandboxDockerEngine,
)
from molecule_api.bonds.docker_spawn import DockerSpawn, DockerTerminal
from molecule_api.bonds.docker_templates import DockerTemplates
from molecule_api.code_sandbox import (
    CapacityHeadroom,
    CommitTemplateOptions,
    DirEntry,
    EgressVerdict,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    HibernationOutcome,
    ListTemplatesOptions,
    ListVolumesOptions,
    PortMapping,
    ProductionHostingCapabilities,
    SandboxArchiveReader,
    SandboxCapacity,
    SandboxConfig,
    SandboxDescriptor,
    SandboxQuery,
    SandboxResourceChange,
    SandboxStatus,
    SandboxTemplate,
    SpawnHandle,
    SpawnOptions,
    VolumeInfo,
)

_PREFIX = "molecule.sandbox."
_SCOPE = f"{_PREFIX}scope"
_PROJECT = f"{_PREFIX}projectId"
_VOLUME = f"{_PREFIX}volumeName"
_TEMPLATE = f"{_PREFIX}templateRef"
_DEFAULT_PORTS = (4000, 5173)
_TOKEN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,120}")
_ID = re.compile(r"[0-9a-f]{12,64}")
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_LIMIT = 64 * 1024 * 1024
_LOGGER = logging.getLogger(__name__)


def resolve_publish_ports(ports: Sequence[int] | None = None) -> list[int]:
    chosen = ports or _DEFAULT_PORTS
    if any(type(port) is not int or not 1 <= port <= 65535 for port in chosen):
        raise ValueError("Publish ports must be integers between 1 and 65535")
    return list(dict.fromkeys(chosen))


async def with_transient_retry[T](
    action: Callable[[], Awaitable[T]],
    *,
    label: str,
    attempts: int = 3,
    on_retry: Callable[[], Awaitable[T | None]] | None = None,
    delay_ms: Callable[[int], float] | None = None,
) -> T:
    """Retry transport failures with an optional check for an already-created object."""
    if attempts < 1:
        raise ValueError("A Docker operation requires at least one attempt")
    for attempt in range(1, attempts + 1):
        try:
            return await action()
        except (DockerSandboxError, TimeoutError, ConnectionError) as error:
            if attempt >= attempts or (
                isinstance(error, DockerSandboxError) and not error.transient
            ):
                raise
            if on_retry is not None:
                with suppress(DockerSandboxError, TimeoutError, ConnectionError):
                    adopted = await on_retry()
                    if adopted is not None:
                        return adopted
            _LOGGER.info(
                "Retrying Docker operation %s after a transport failure", label
            )
            await asyncio.sleep(
                (delay_ms(attempt) if delay_ms else 400 * attempt) / 1000
            )
    raise AssertionError("Docker retry loop ended without an attempt")


def _validate_token(value: str, description: str) -> str:
    if not _TOKEN.fullmatch(value):
        raise ValueError(f"Invalid Docker sandbox {description}")
    return value


def _path(value: str, *, root_allowed: bool = True) -> PurePosixPath:
    path = PurePosixPath(value)
    if (
        not path.is_absolute()
        or path.anchor != "/"
        or ".." in path.parts
        or "\x00" in value
        or (not root_allowed and path == PurePosixPath("/"))
    ):
        raise ValueError("An absolute sandbox path is required")
    return path


def _environment(variables: Mapping[str, str]) -> list[str]:
    if any(
        not _ENV_NAME.fullmatch(key) or "\x00" in value
        for key, value in variables.items()
    ):
        raise ValueError("Invalid sandbox environment assignment")
    return [f"{name}={value}" for name, value in variables.items()]


def _resource_limits(
    resources: SandboxResourceChange, *, mutable: bool
) -> dict[str, int]:
    limits = {}
    if "cpu" in resources:
        cpu = resources["cpu"]
        if not math.isfinite(cpu) or cpu <= 0:
            raise ValueError("Sandbox CPU must be positive and finite")
        limits["NanoCpus"] = round(cpu * 1_000_000_000)
    if "memoryMB" in resources:
        memory = resources["memoryMB"]
        if type(memory) is not int or memory <= 0:
            raise ValueError("Sandbox memory must be a positive integer")
        limits["Memory"] = memory * 1024 * 1024
        limits["MemorySwap"] = limits["Memory"] * 2
    if "pidsLimit" in resources:
        pids = resources["pidsLimit"]
        if type(pids) is not int or pids < 1:
            raise ValueError("Sandbox process limit must be a positive integer")
        limits["PidsLimit"] = pids
    if resources.get("cpuKind", "shared") != "shared":
        raise ValueError("Docker cannot select dedicated CPU hardware")
    if mutable and "diskMB" in resources:
        raise ValueError("Docker cannot resize the sandbox filesystem in place")
    return limits


def _multiplex(data: bytes) -> tuple[str, str]:
    stdout, stderr = bytearray(), bytearray()
    offset = 0
    while offset < len(data):
        if offset + 8 > len(data):
            raise DockerSandboxError("execute stream framing", None)
        kind = data[offset]
        length = int.from_bytes(data[offset + 4 : offset + 8], "big")
        offset += 8
        if offset + length > len(data) or kind not in {1, 2}:
            raise DockerSandboxError("execute stream framing", None)
        (stdout if kind == 1 else stderr).extend(data[offset : offset + length])
        offset += length
    return stdout.decode(errors="replace"), stderr.decode(errors="replace")


def _make_archive(name: str, data: bytes) -> bytes:
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as tar:
        member = tarfile.TarInfo(name)
        member.size = len(data)
        member.mode = 0o644
        tar.addfile(member, io.BytesIO(data))
    return archive.getvalue()


class DockerSandboxProvider:
    name = "docker"
    hosting_capabilities: ClassVar[ProductionHostingCapabilities] = {
        "longLived": True,
        "routable": True,
    }

    def __init__(
        self,
        *,
        socket_path: str | None = None,
        api_version: str = "v1.47",
        host: str | None = None,
        port: int | None = None,
        scope: str | None = None,
        network: str | None = None,
        base_image: str | None = None,
        preview_url_template: str = "http://127.0.0.1:{port}",
        default_cpu: float = 1,
        default_memory_mb: int = 1024,
        template_repository: str | None = None,
        template_registry: str | None = None,
        template_registry_auth: str | None = None,
        publish_host_ip: str | None = None,
    ) -> None:
        ambient_endpoint = False
        if (
            host is None
            and port is None
            and socket_path is None
            and (endpoint := os.getenv("DOCKER_HOST"))
        ):
            parsed = urlsplit(endpoint)
            if parsed.scheme == "unix" and parsed.path:
                socket_path = unquote(parsed.path)
            elif (
                parsed.scheme == "tcp"
                and parsed.hostname
                and not (
                    parsed.username
                    or parsed.password
                    or parsed.path
                    or parsed.query
                    or parsed.fragment
                )
            ):
                host, port, ambient_endpoint = parsed.hostname, parsed.port, True
        if host is not None or port is not None:
            host = host or "127.0.0.1"
            if any(character in host for character in "/@?#") or any(
                character.isspace() for character in host
            ):
                raise ValueError("Invalid Docker TCP host")
            port = 2375 if port is None else port
            if type(port) is not int or not 1 <= port <= 65535:
                raise ValueError("Invalid Docker TCP port")
            socket_path = None
        else:
            socket_path = (
                socket_path
                or os.getenv("DOCKER_SOCKET_PATH")
                or os.getenv("DOCKER_SOCKET")
                or "/var/run/docker.sock"
            )
        self.engine = SandboxDockerEngine(
            socket_path,
            api_version=api_version,
            host=host,
            port=port or 2375,
            ambient_endpoint=ambient_endpoint,
        )
        self._docker_host = host
        self._publish_host_ip = publish_host_ip
        self.scope = _validate_token(
            scope or os.getenv("MOLECULE_SANDBOX_SCOPE") or "python", "scope"
        )
        self.network = _validate_token(
            network
            or os.getenv("SANDBOX_DOCKER_NETWORK")
            or f"molecule-sandbox-{self.scope}",
            "network",
        )
        if self.network in {"bridge", "host", "none"}:
            raise ValueError(
                "The sandbox requires a dedicated bridge with inter-container communication disabled"
            )
        self.base_image = (
            base_image or os.getenv("SANDBOX_BASE_IMAGE") or "node:22-slim"
        )
        self._templates = DockerTemplates(
            self.engine,
            base_image=self.base_image,
            repository=template_repository
            or os.getenv("SANDBOX_TEMPLATE_REPOSITORY")
            or "molecule-sandbox-template",
            registry=template_registry or os.getenv("SANDBOX_TEMPLATE_REGISTRY"),
            registry_auth=template_registry_auth
            or os.getenv("SANDBOX_TEMPLATE_REGISTRY_AUTH"),
            scope_label=_SCOPE,
            scope=self.scope,
        )
        self.preview_url_template = preview_url_template
        self._defaults = _resource_limits(
            {"cpu": default_cpu, "memoryMB": default_memory_mb, "pidsLimit": 512},
            mutable=False,
        )
        self._network_lock = asyncio.Lock()
        self._network_ready = False

    async def aclose(self) -> None:
        await self.engine.aclose()

    async def verify_egress(self) -> EgressVerdict:
        return await verify_docker_egress(self.engine, self.base_image, self.network)

    async def capacity(self) -> SandboxCapacity:
        if not self.engine.daemon_is_local:
            return {
                "admits": None,
                "detail": (
                    "The Docker daemon is reached over a TCP endpoint, so this process cannot measure the "
                    "storage or memory the daemon actually writes to. No headroom is reported rather than "
                    "reporting this machine's numbers for a different machine."
                ),
                "headroom": {},
            }
        notes = []
        headroom: CapacityHeadroom = {}
        root = "/var/lib/docker"
        try:
            info = await self.engine.json("GET", "/info", "measure sandbox capacity")
            root = info.get("DockerRootDir") or root
        except DockerSandboxError:
            notes.append(f"could not read the daemon's storage root, assumed {root}")
        try:
            stat = await asyncio.to_thread(os.statvfs, root)
            headroom["diskBytes"] = stat.f_bavail * stat.f_frsize
            if stat.f_ffree > 0:
                headroom["inodes"] = stat.f_ffree
        except OSError:
            notes.append(f"free space on {root} is unmeasurable")
        try:
            text = await asyncio.to_thread(Path("/proc/meminfo").read_text)
            memory = re.search(r"^MemAvailable:\s+(\d+) kB$", text, re.MULTILINE)
        except OSError:
            memory = None
        if memory is None:
            notes.append("available memory is unreadable on this platform")
        else:
            headroom["memoryBytes"] = int(memory[1]) * 1024
        detail = f"Measured the host backing the local Docker daemon ({root})"
        if notes:
            detail += "; " + "; ".join(notes)
        return {"admits": None, "detail": detail + ".", "headroom": headroom}

    async def commit_template(self, options: CommitTemplateOptions) -> SandboxTemplate:
        sandbox = await self._inspect(options["sandboxId"])
        if sandbox is None:
            raise DockerSandboxError("find the source sandbox", 404)
        return await self._templates.commit({**options, "sandboxId": sandbox["Id"]})

    async def get_template(self, template_id: str) -> SandboxTemplate | None:
        return await self._templates.get(template_id)

    async def list_templates(
        self, options: ListTemplatesOptions | None = None
    ) -> list[SandboxTemplate]:
        return await self._templates.list(options)

    async def remove_template(self, template_id: str) -> None:
        await self._templates.remove(template_id)

    async def publish_template(self, template_id: str) -> None:
        await self._templates.publish(template_id)

    async def fetch_template(self, template_id: str) -> SandboxTemplate | None:
        return await self._templates.fetch(template_id)

    async def _limits_available(self, limits: Mapping[str, int]) -> bool:
        info = await self.engine.json("GET", "/info", "read resource capabilities")
        if info.get("CgroupDriver") == "none":
            return False
        controllers = {
            "NanoCpus": "CPUCfsQuota",
            "Memory": "MemoryLimit",
            "MemorySwap": "SwapLimit",
            "PidsLimit": "PidsLimit",
        }
        return all(info.get(controllers[name]) is not False for name in limits)

    async def _ensure_network(self) -> None:
        async with self._network_lock:
            if self._network_ready:
                return
            route = f"/networks/{quote(self.network, safe='')}"
            info = await self.engine.json(
                "GET", route, "inspect isolated network", acceptable=(404,)
            )
            if info is None:
                try:
                    await self.engine.json(
                        "POST",
                        "/networks/create",
                        "create isolated network",
                        body={
                            "Name": self.network,
                            "Driver": "bridge",
                            "Labels": {_SCOPE: self.scope},
                            "Options": {
                                "com.docker.network.bridge.enable_icc": "false"
                            },
                        },
                    )
                except DockerSandboxError as error:
                    if error.status != 409:
                        raise
                info = await self.engine.json("GET", route, "inspect isolated network")
            if (
                info.get("Driver") != "bridge"
                or (info.get("Options") or {}).get(
                    "com.docker.network.bridge.enable_icc"
                )
                != "false"
            ):
                raise ValueError(
                    "The configured sandbox network does not provide client isolation"
                )
            self._network_ready = True

    async def create(self, config: SandboxConfig) -> DockerSandbox:
        project = config["projectId"].strip()
        if not project:
            raise ValueError("A project id is required for a sandbox")
        if config.get("region") not in (None, "local") or config.get(
            "idleAction"
        ) not in (None, "off"):
            raise ValueError("The local Docker sandbox has no region or idle proxy")
        image = config.get("image", self.base_image)
        template_ref = None
        if template_id := config.get("templateId"):
            template = await self.get_template(template_id)
            if template is None:
                raise DockerSandboxError("find sandbox template", 404)
            image = template_ref = template["ref"]
        ports = resolve_publish_ports(config.get("publishPorts"))
        publish_host = ipaddress.ip_address(
            self._publish_host_ip or os.getenv("DOCKER_PUBLISH_HOST_IP") or "127.0.0.1"
        )
        if publish_host.is_unspecified and os.getenv("NODE_ENV") == "production":
            if os.getenv("MOL_DOCKER_ALLOW_PUBLIC_BINDS") not in {"1", "true"}:
                raise ValueError(
                    "Docker sandbox ports cannot bind every interface in production"
                )
            _LOGGER.warning(
                "Docker sandbox ports bind every interface by explicit configuration"
            )
        labels = dict(config.get("labels", {}))
        if any(key.startswith(_PREFIX) for key in labels):
            raise ValueError("Docker sandbox control labels are reserved")
        labels.update({_SCOPE: self.scope, _PROJECT: project})
        if template_ref is not None:
            labels[_TEMPLATE] = template_ref
        await self._ensure_network()
        host: dict[str, Any] = {
            **self._defaults,
            "NetworkMode": self.network,
            "Init": True,
            "SecurityOpt": ["no-new-privileges"],
            "CapDrop": ["ALL"],
            "PortBindings": {
                f"{port}/tcp": [{"HostIp": str(publish_host), "HostPort": ""}]
                for port in ports
            },
            "Tmpfs": {"/tmp": "rw,noexec,nosuid,size=64m"},
            "RestartPolicy": {"Name": config.get("restartPolicy", "no")},
        }
        if (resources := config.get("resources")) is not None:
            limits = _resource_limits(
                cast(SandboxResourceChange, resources), mutable=False
            )
            if limits and not await self._limits_available(limits):
                raise ValueError(
                    "The Docker daemon cannot enforce the requested sandbox resource limits"
                )
            host.update(limits)
            limit = resources["diskMB"]
            if type(limit) is not int or limit <= 0:
                raise ValueError("Sandbox disk size must be a positive integer")
            host["StorageOpt"] = {"size": f"{limit}M"}
        if volume := config.get("volumeName"):
            mount = _path(
                config.get("volumeMountPath", "/workspace"), root_allowed=False
            )
            if mount.parts[1] in {"proc", "sys", "dev", "etc"}:
                raise ValueError("The sandbox volume cannot mount over a system path")
            await self.create_volume(volume)
            labels[_VOLUME] = volume
            host["Mounts"] = [
                {"Type": "volume", "Source": volume, "Target": str(mount)}
            ]
        body = {
            "Image": image,
            "Cmd": config.get("command") or ["sleep", "infinity"],
            "Env": _environment(
                {**config.get("selfDeliveredEnv", {}), **config.get("env", {})}
            ),
            "WorkingDir": "/workspace",
            "Labels": labels,
            "HostConfig": host,
            "ExposedPorts": {f"{port}/tcp": {} for port in ports},
        }
        name = f"molecule-sandbox-{uuid4().hex}"

        async def create_container() -> dict[str, Any]:
            return await self.engine.json(
                "POST",
                "/containers/create",
                "create container",
                body=body,
                params={"name": name},
            )

        async def adopt_container() -> dict[str, Any] | None:
            observed = await self.engine.json(
                "GET",
                f"/containers/{name}/json",
                "check timed-out container creation",
                acceptable=(404,),
            )
            if (
                observed
                and ((observed.get("Config") or {}).get("Labels") or {}).get(_SCOPE)
                == self.scope
            ):
                return observed
            return None

        result = await with_transient_retry(
            create_container, label="create sandbox", on_retry=adopt_container
        )
        sandbox = await self.get(result["Id"])
        if sandbox is None:
            raise DockerSandboxError("read newly created container", None)
        try:
            await sandbox.start()
            if sandbox.status != "running":
                raise DockerSandboxError("container startup", None)
        except BaseException:
            try:
                await asyncio.shield(self.destroy(sandbox.id))
            except Exception as error:  # noqa: BLE001 - preserve the startup failure
                _LOGGER.warning(
                    "Sandbox startup cleanup failed (%s)", type(error).__name__
                )
            raise
        return sandbox

    async def _inspect(self, sandbox_id: str) -> dict[str, Any] | None:
        if not _ID.fullmatch(sandbox_id):
            return None
        info = await self.engine.json(
            "GET",
            f"/containers/{sandbox_id}/json",
            "inspect container",
            acceptable=(404,),
        )
        if (
            not isinstance(info, dict)
            or ((info.get("Config") or {}).get("Labels") or {}).get(_SCOPE)
            != self.scope
        ):
            return None
        return info

    async def get(self, sandbox_id: str) -> DockerSandbox | None:
        info = await self._inspect(sandbox_id)
        return DockerSandbox(self, info) if info is not None else None

    async def describe(self, sandbox_id: str) -> SandboxDescriptor | None:
        info = await self._inspect(sandbox_id)
        return _descriptor(info, self._docker_host) if info else None

    async def read_only(self, sandbox_id: str) -> SandboxArchiveReader | None:
        item = await self.get(sandbox_id)
        return _ReadOnlySandbox(item) if item and item.status == "running" else None

    async def _containers(self) -> list[dict[str, Any]]:
        return cast(
            list[dict[str, Any]],
            await self.engine.json(
                "GET",
                "/containers/json",
                "list containers",
                params={
                    "all": "true",
                    "filters": json.dumps({"label": [f"{_SCOPE}={self.scope}"]}),
                },
            ),
        )

    async def find(self, query: SandboxQuery | None = None) -> list[SandboxDescriptor]:
        query = query or {}
        results = []
        for container in await self._containers():
            result = await self.describe(container["Id"])
            if result is None or (
                "projectId" in query and result["projectId"] != query["projectId"]
            ):
                continue
            if "statuses" in query and result["status"] not in query["statuses"]:
                continue
            if any(
                result["labels"].get(key) != value
                for key, value in query.get("labels", {}).items()
            ):
                continue
            results.append(result)
        return results

    async def destroy(self, sandbox_id: str) -> None:
        info = await self._inspect(sandbox_id)
        if info is None:
            return
        volume = _descriptor(info)["volumeName"]
        await self.engine.bytes(
            "DELETE",
            f"/containers/{info['Id']}",
            "destroy container",
            params={"force": "true"},
            acceptable=(404,),
        )
        if volume:
            try:
                await self.remove_volume(volume)
            except DockerSandboxError as error:
                if error.status != 409:
                    raise

    async def _volume(self, name: str) -> dict[str, Any] | None:
        _validate_token(name, "volume name")
        return cast(
            dict[str, Any] | None,
            await self.engine.json(
                "GET", f"/volumes/{name}", "inspect volume", acceptable=(404,)
            ),
        )

    def _owns_volume(self, volume: Mapping[str, Any]) -> bool:
        return (volume.get("Labels") or {}).get(_SCOPE) == self.scope

    async def create_volume(self, name: str) -> None:
        volume = await self._volume(name)
        if volume is None:
            volume = await self.engine.json(
                "POST",
                "/volumes/create",
                "create volume",
                body={"Name": name, "Labels": {_SCOPE: self.scope}},
            )
        if not self._owns_volume(volume):
            raise ValueError(
                "The requested Docker volume is owned outside this sandbox scope"
            )

    async def remove_volume(self, name: str) -> None:
        if (volume := await self._volume(name)) is not None and self._owns_volume(
            volume
        ):
            await self.engine.bytes(
                "DELETE", f"/volumes/{name}", "remove volume", acceptable=(404,)
            )

    async def volume_exists(self, name: str) -> bool:
        return (volume := await self._volume(name)) is not None and self._owns_volume(
            volume
        )

    async def list_volumes(
        self, options: ListVolumesOptions | None = None
    ) -> list[VolumeInfo]:
        options = options or {}
        payload = await self.engine.json(
            "GET",
            "/volumes",
            "list volumes",
            params={"filters": json.dumps({"label": [f"{_SCOPE}={self.scope}"]})},
        )
        attached_names = {
            mount.get("Name")
            for c in await self._containers()
            for mount in c.get("Mounts") or []
            if mount.get("Type") == "volume"
        }
        records: list[VolumeInfo] = []
        for volume in payload.get("Volumes") or []:
            name = volume["Name"]
            attached = name in attached_names
            if not name.startswith(options.get("namePrefix", "")) or (
                "attached" in options and attached != options["attached"]
            ):
                continue
            records.append(
                {
                    "name": name,
                    "attached": attached,
                    "createdAt": volume.get("CreatedAt"),
                    "sizeBytes": None,
                }
            )
        return sorted(records, key=lambda record: record["name"])

    async def list(self, user_id: str) -> list[DockerSandbox]:
        results = []
        for container in await self._containers():
            metadata = container.get("Labels") or {}
            owner = metadata.get("userId")
            if owner and owner != user_id:
                continue
            if sandbox := await self.get(container["Id"]):
                results.append(sandbox)
        return results


def _descriptor(
    info: dict[str, Any], daemon_host: str | None = None
) -> SandboxDescriptor:
    labels = (info.get("Config") or {}).get("Labels") or {}
    state = info.get("State") or {}
    status: SandboxStatus = "stopped"
    if state.get("Paused"):
        status = "sleeping"
    elif state.get("Running"):
        status = "running"
    elif state.get("Status") == "created":
        status = "creating"
    ports: list[PortMapping] = []
    for key, bindings in (
        (info.get("NetworkSettings") or {}).get("Ports") or {}
    ).items():
        port, _, kind = key.partition("/")
        if kind != "tcp" or not port.isdigit():
            continue
        for binding in bindings or []:
            if binding["HostPort"].isdigit():
                host = binding["HostIp"]
                if daemon_host and host in {"0.0.0.0", "::"}:
                    host = daemon_host
                ports.append(
                    {
                        "sandboxPort": int(port),
                        "host": host,
                        "port": int(binding["HostPort"]),
                    }
                )
    started = state.get("StartedAt")
    return {
        "id": info["Id"],
        "projectId": labels.get(_PROJECT),
        "status": status,
        "labels": dict(labels),
        "createdAt": info.get("Created"),
        "startedAt": started if started and not started.startswith("0001-") else None,
        "templateRef": labels.get(_TEMPLATE),
        "volumeName": labels.get(_VOLUME),
        "ports": ports,
    }


class _ReadOnlySandbox:
    def __init__(self, sandbox: DockerSandbox) -> None:
        self._sandbox = sandbox

    async def read_file_bytes(self, path: str) -> bytes:
        await self._check_running()
        return await self._sandbox.read_file_bytes(path)

    async def export_files(self, path: str) -> AsyncIterable[bytes]:
        await self._check_running()
        return await self._sandbox.export_files(path)

    async def _check_running(self) -> None:
        await self._sandbox._refresh()
        if self._sandbox.status != "running":
            raise DockerSandboxError("read inactive sandbox files", None)


class DockerSandbox:
    def __init__(self, provider: DockerSandboxProvider, info: dict[str, Any]) -> None:
        self._provider = provider
        self._descriptor = _descriptor(info, provider._docker_host)
        self.id = self._descriptor["id"]
        self.status = self._descriptor["status"]
        self._listeners: list[Callable[[FileChangeEvent], None]] = []

    @property
    def preview_url(self) -> str:
        return self.get_preview_url()

    async def _refresh(self) -> dict[str, Any]:
        info = await self._provider._inspect(self.id)
        if info is None:
            raise DockerSandboxError("inspect container", 404)
        self._descriptor = _descriptor(info, self._provider._docker_host)
        self.status = self._descriptor["status"]
        return info

    async def _change(
        self, operation: str, acceptable: tuple[int, ...] = ()
    ) -> dict[str, Any]:
        await self._refresh()
        await self._provider.engine.bytes(
            "POST",
            f"/containers/{self.id}/{operation}",
            operation,
            acceptable=acceptable,
        )
        return await self._refresh()

    async def start(self) -> None:
        await self._refresh()
        if self.status == "sleeping":
            await self._change("unpause")
        else:
            await self._change("start", (304,))

    async def stop(self) -> None:
        await self._refresh()
        if self.status == "sleeping":
            await self._change("unpause")
        await self._change("stop", (304,))

    async def sleep(self) -> None:
        await self._refresh()
        if self.status == "running":
            await self._change("pause")

    async def wake(self) -> None:
        await self.start()

    async def hibernate(self) -> HibernationOutcome:
        await self._refresh()
        try:
            await self.sleep()
        except DockerSandboxError:
            if await self._provider._limits_available({}):
                raise
            await self.stop()
        preserved = self.status == "sleeping"
        return {
            "processesPreserved": preserved,
            "mechanism": "docker-pause" if preserved else "stopped",
        }

    async def resume(self) -> HibernationOutcome:
        await self._refresh()
        paused = self.status == "sleeping"
        await self.wake()
        return {
            "processesPreserved": paused,
            "mechanism": "docker-pause" if paused else "cold-start",
        }

    async def set_resources(self, resources: SandboxResourceChange) -> None:
        limits = _resource_limits(resources, mutable=True)
        if limits:
            if not await self._provider._limits_available(limits):
                raise ValueError(
                    "The Docker daemon cannot enforce live sandbox resource updates"
                )
            await self._refresh()
            await self._provider.engine.json(
                "POST",
                f"/containers/{self.id}/update",
                "update container resources",
                body=limits,
            )

    def get_preview_url(self, port: int | None = None) -> str:
        ports = self._descriptor["ports"]
        if port is None:
            port = (
                5173
                if any(item["sandboxPort"] == 5173 for item in ports)
                else next((item["sandboxPort"] for item in ports), None)
            )
        return next(
            (
                self._provider.preview_url_template.replace("{port}", str(item["port"]))
                for item in ports
                if item["sandboxPort"] == port
            ),
            "",
        )

    async def _exec(
        self, argv: Sequence[str], options: ExecOptions | None = None
    ) -> ExecResult:
        await self._refresh()
        if self.status != "running":
            raise DockerSandboxError("execute in inactive container", None)
        options = options or {}
        body: dict[str, Any] = {
            "Cmd": list(argv),
            "AttachStdout": True,
            "AttachStderr": True,
            "Tty": False,
        }
        if "cwd" in options:
            body["WorkingDir"] = str(_path(options["cwd"]))
        if options.get("env"):
            body["Env"] = _environment(options["env"])
        engine = self._provider.engine
        entry = await engine.json(
            "POST", f"/containers/{self.id}/exec", "start exec session", body=body
        )
        identifier = entry.get("Id", "")
        if not _ID.fullmatch(identifier):
            raise DockerSandboxError("read exec identifier", None)
        seconds = options.get("timeout", 120_000) / 1000
        try:
            async with asyncio.timeout(seconds):
                output = await engine.bytes(
                    "POST",
                    f"/exec/{identifier}/start",
                    "execute command",
                    body={"Detach": False, "Tty": False},
                    maximum=16 * 1024 * 1024,
                )
        except TimeoutError:
            raise DockerSandboxError("execute deadline", None) from None
        result = await engine.json(
            "GET", f"/exec/{identifier}/json", "inspect exec exit"
        )
        stdout, stderr = _multiplex(output)
        return {"stdout": stdout, "stderr": stderr, "exitCode": result["ExitCode"]}

    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult:
        return await self._exec(("sh", "-lc", command), options)

    async def spawn(
        self, command: str, options: SpawnOptions | None = None
    ) -> SpawnHandle:
        await self._refresh()
        if self.status != "running":
            raise DockerSandboxError("attach exec in inactive container", None)
        options = options or {}
        marker = f"/tmp/.molecule-exec-{uuid4().hex}"
        size = options.get("pty")
        tty = size is not None
        body: dict[str, Any] = {
            "Cmd": [
                "sh",
                "-c",
                'umask 077; printf "%s\\n" "$$" > "$1" || exit 125; exec sh -c "$2"',
                "molecule-exec",
                marker,
                command,
            ],
            "AttachStdin": True,
            "AttachStdout": True,
            "AttachStderr": True,
            "Tty": tty,
            "WorkingDir": str(_path(options.get("cwd", "/workspace"))),
            "Env": _environment(options.get("env", {})),
        }
        if size is not None:
            if any(
                type(size[key]) is not int or not 1 <= size[key] <= 65535
                for key in ("rows", "cols")
            ):
                raise ValueError(
                    "Docker terminal rows and columns must be positive integers"
                )
            body["ConsoleSize"] = [size["rows"], size["cols"]]
        engine = self._provider.engine
        entry = await engine.json(
            "POST",
            f"/containers/{self.id}/exec",
            "create attached exec session",
            body=body,
        )
        exec_id = entry.get("Id", "")
        streams = await engine.open_exec_stream(exec_id, tty=tty)

        async def terminate() -> None:
            result = await self._exec(
                (
                    "sh",
                    "-c",
                    (
                        'read -r pid < "$1" || exit 125; '
                        'case "$pid" in ""|*[!0-9]*) exit 125;; esac; '
                        '[ "$pid" -gt 1 ] && kill -KILL "$pid"'
                    ),
                    "molecule-exec",
                    marker,
                )
            )
            if result["exitCode"]:
                raise DockerSandboxError("terminate attached exec", None)

        async def cleanup() -> None:
            await self._exec(("rm", "-f", "--", marker))

        handle = DockerTerminal if tty else DockerSpawn
        return handle(
            engine, exec_id, streams, tty=tty, terminate=terminate, cleanup=cleanup
        )

    async def _archive(self, path: PurePosixPath) -> bytes:
        await self._refresh()
        return await self._provider.engine.bytes(
            "GET",
            f"/containers/{self.id}/archive",
            "read sandbox archive",
            params={"path": str(path)},
        )

    async def read_file_bytes(self, path: str) -> bytes:
        target = _path(path, root_allowed=False)
        data = await self._archive(target)
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as archive:
            for item in archive:
                if item.isfile() and PurePosixPath(item.name).name == target.name:
                    handle = archive.extractfile(item)
                    if handle is not None:
                        return handle.read(_LIMIT)
        raise IsADirectoryError("The sandbox path is not a regular file")

    async def read_file(self, path: str) -> str:
        return (await self.read_file_bytes(path)).decode(errors="replace")

    async def _upload(self, path: PurePosixPath, archive: bytes) -> None:
        result = await self._exec(("mkdir", "-p", "--", str(path)))
        if result["exitCode"] != 0:
            raise DockerSandboxError("prepare archive destination", None)
        await self._provider.engine.bytes(
            "PUT",
            f"/containers/{self.id}/archive",
            "write sandbox archive",
            content=archive,
            headers={"Content-Type": "application/x-tar"},
            params={"path": str(path), "noOverwriteDirNonDir": "true"},
        )

    async def write_file_bytes(self, path: str, data: bytes) -> None:
        target = _path(path, root_allowed=False)
        if len(data) > _LIMIT - 16_384:
            raise ValueError("Sandbox file exceeds the upload byte limit")
        event: FileChangeEvent = {"type": "modify", "path": str(target)}
        existing = await self._exec(("test", "-e", str(target)))
        if existing["exitCode"] != 0:
            event["type"] = "create"
        await self._upload(target.parent, _make_archive(target.name, data))
        self._emit(event)

    async def write_file(self, path: str, content: str) -> None:
        await self.write_file_bytes(path, content.encode())

    async def read_dir(self, path: str) -> list[DirEntry]:
        target = _path(path)
        data = await self._archive(target)
        results: list[DirEntry] = []
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as archive:
            root = archive.next()
            if root is None or not root.isdir():
                raise NotADirectoryError("The sandbox path is not a directory")
            root_path = PurePosixPath(root.name)
            for item in archive:
                relative = PurePosixPath(item.name)
                if relative == root_path or relative.parent != root_path:
                    continue
                entry: DirEntry = {
                    "name": relative.name,
                    "type": "directory" if item.isdir() else "file",
                    "size": item.size,
                }
                if item.issym():
                    entry["symlinkTarget"] = item.linkname
                results.append(entry)
        return sorted(results, key=lambda item: item["name"])

    async def delete_file(self, path: str) -> None:
        target = str(_path(path, root_allowed=False))
        result = await self._exec(("rm", "-f", "--", target))
        if result["exitCode"] != 0:
            raise DockerSandboxError("delete sandbox file", None)
        self._emit({"type": "delete", "path": target})

    def on_file_change(
        self, listener: Callable[[FileChangeEvent], None]
    ) -> Callable[[], None]:
        self._listeners.append(listener)

        def unsubscribe() -> None:
            if listener in self._listeners:
                self._listeners.remove(listener)

        return unsubscribe

    def _emit(self, event: FileChangeEvent) -> None:
        for listener in tuple(self._listeners):
            try:
                listener(event)
            except Exception as error:  # noqa: BLE001 - another subscriber's failure cannot undo the action
                _LOGGER.warning(
                    "Sandbox file-change listener failed (%s)", type(error).__name__
                )

    async def export_files(self, path: str) -> AsyncIterable[bytes]:
        data = await self._archive(_path(path))

        async def chunks() -> AsyncIterator[bytes]:
            for offset in range(0, len(data), 65_536):
                yield data[offset : offset + 65_536]

        return chunks()

    async def import_files(self, path: str, archive: AsyncIterable[bytes]) -> None:
        target = _path(path)
        data = bytearray()
        async for chunk in archive:
            if len(data) + len(chunk) > _LIMIT:
                raise ValueError("Sandbox archive exceeds the transfer byte limit")
            data.extend(chunk)
        clean = io.BytesIO()
        total = 0
        with (
            tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as source,
            tarfile.open(fileobj=clean, mode="w") as output,
        ):
            for member in source:
                name = PurePosixPath(member.name)
                if (
                    name.is_absolute()
                    or not name.parts
                    or ".." in name.parts
                    or not (member.isfile() or member.isdir())
                ):
                    raise ValueError(
                        "Sandbox archive contains an unsupported path or member"
                    )
                total += member.size
                if total > _LIMIT:
                    raise ValueError(
                        "Expanded sandbox archive exceeds the transfer byte limit"
                    )
                safe = tarfile.TarInfo(str(name))
                safe.type = tarfile.DIRTYPE if member.isdir() else tarfile.REGTYPE
                safe.size = member.size
                safe.mode = member.mode & 0o777
                output.addfile(
                    safe, source.extractfile(member) if member.isfile() else None
                )
        await self._upload(target, clean.getvalue())
