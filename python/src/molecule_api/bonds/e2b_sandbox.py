"""Run the E2B sandbox lifecycle through the official asynchronous SDK."""

import asyncio
import json
import logging
import math
import os
import re
from collections import OrderedDict
from collections.abc import AsyncIterable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import PurePosixPath
from shlex import quote
from tempfile import SpooledTemporaryFile
from time import time
from typing import Any, Protocol
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
from weakref import WeakValueDictionary

from molecule_api.bonds.e2b_process import E2BProcess, E2BTerminal
from molecule_api.bonds.sandbox_archive import safe_import_archive
from molecule_api.code_sandbox import (
    CommitTemplateOptions,
    DirEntry,
    EgressVerdict,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    HibernationOutcome,
    ListTemplatesOptions,
    ListVolumesOptions,
    ProductionHostingCapabilities,
    SandboxArchiveExportOptions,
    SandboxConfig,
    SandboxDescriptor,
    SandboxStatus,
    SandboxTemplate,
    SpawnHandle,
    SpawnOptions,
    VolumeInfo,
)

DEFAULT_PREVIEW_PORT = 5173
DEFAULT_TIMEOUT_MS = 3_600_000
NON_PUBLIC_IPV4_CIDRS = (
    "10.0.0.0/8",
    "100.64.0.0/10",
    "127.0.0.0/8",
    "169.254.0.0/16",
    "172.16.0.0/12",
    "192.0.0.0/24",
    "192.0.2.0/24",
    "192.168.0.0/16",
    "198.18.0.0/15",
    "198.51.100.0/24",
    "203.0.113.0/24",
    "224.0.0.0/4",
    "240.0.0.0/4",
)
_ALLOWED_PROBE_HOST = "registry.npmjs.org"
_DENIED_PROBE_HOST = "example.com"
_SANDBOX_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}")
_DOMAIN = re.compile(
    r"(?:[A-Za-z0-9][A-Za-z0-9-]{0,62}\.)+[A-Za-z0-9][A-Za-z0-9-]{0,62}"
)
_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
_LOGGER = logging.getLogger(__name__)


def _archive_path(value: str) -> PurePosixPath:
    path = PurePosixPath(value)
    if (
        path.anchor != "/"
        or len(path.parts) < 2
        or ".." in path.parts
        or "\x00" in value
    ):
        raise ValueError("E2B archive paths must be absolute paths below /")
    return path


def _state(row: Any) -> SandboxStatus:
    return (
        "sleeping" if getattr(row.state, "value", row.state) == "paused" else "running"
    )


def _timestamp(value: datetime | None) -> str | None:
    return (
        None
        if value is None
        else value.astimezone(UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def classify_egress_probe(
    allowed: str, denied_host: str, denied_ip: str
) -> EgressVerdict:
    """Classify a positive control and two independent denied witnesses."""
    if any(re.fullmatch(r"[1-5][0-9]{2}", value) for value in (denied_host, denied_ip)):
        return {
            "state": "open",
            "detail": "A non-allowlisted E2B egress witness reached its destination.",
            "remediation": "Check that the E2B account enforces the configured egress policy.",
        }
    if not re.fullmatch(r"[1-5][0-9]{2}", allowed):
        return {
            "state": "inconclusive",
            "detail": "The allowlisted E2B control host did not answer.",
        }
    if all(re.fullmatch(r"0*", value) for value in (denied_host, denied_ip)):
        return {
            "state": "filtered",
            "detail": "E2B reached the allowlisted host and blocked the denied hostname and IP.",
        }
    return {
        "state": "inconclusive",
        "detail": "The E2B egress observation was unreadable.",
    }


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


@dataclass
class E2BArchiveDownload:
    """File-specific download capability with a Unix millisecond deadline."""

    url: str = field(repr=False)
    expires_at: float
    _sandbox: "E2BSandbox" = field(repr=False)
    _path: str = field(repr=False)
    _disposed: bool = False
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock, repr=False)

    async def dispose(self) -> None:
        from e2b.exceptions import NotFoundException

        async with self._lock:
            if self._disposed:
                return
            try:
                await self._sandbox.delete_file(self._path)
            except NotFoundException:
                # An absent file is the requested disposal state.
                pass
            except Exception:  # noqa: BLE001 - vendor errors may include signed URLs
                raise RuntimeError("E2B archive scratch cleanup failed") from None
            self._disposed = True


class E2BReadHandleStore(Protocol):
    """Application-provided encrypted storage for a sandbox-scoped file credential."""

    async def get(self, sandbox_id: str) -> str | None: ...
    async def set(self, sandbox_id: str, serialized: str) -> None: ...


class E2BSandbox:
    def __init__(self, provider: "E2BSandboxProvider", handle: Any) -> None:
        self._provider = provider
        self._handle = handle
        self.id = handle.sandbox_id
        self.status: SandboxStatus = "running"
        self._gate = provider._gate_for(self.id)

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
            paused = await self._handle.pause(mode="full", strict=True)
            self.status = "sleeping"
            outcome: HibernationOutcome = {
                "processesPreserved": True,
                "mechanism": "pause",
            }
            if not paused:
                outcome["detail"] = "the sandbox was already paused"
            return outcome

    async def resume(self) -> HibernationOutcome:
        async with self._gate:
            self._handle = await self._provider._connect(self.id, extend=True)
            await self._provider._remember(self._handle)
            self.status = "running"
            return {"processesPreserved": True, "mechanism": "resume"}

    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult:
        options = options or {}
        timeout = options.get("timeout")
        seconds = timeout / 1000 if timeout is not None else 60
        if not 0 < seconds < math.inf:
            raise ValueError("E2B command timeout must be positive and finite")
        from e2b.sandbox_async.commands.command_handle import CommandExitException

        try:
            async with self._gate:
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

    async def spawn(
        self, command: str, options: SpawnOptions | None = None
    ) -> SpawnHandle:
        options = options or {}
        terminal = options.get("pty")
        if terminal and any(
            type(terminal.get(key)) is not int or not 1 <= terminal[key] <= 1000
            for key in ("rows", "cols")
        ):
            raise ValueError(
                "E2B terminal dimensions must be integers between 1 and 1000"
            )
        timeout = options.get("timeout", 3_600_000) / 1000
        if not 0 < timeout < math.inf:
            raise ValueError("E2B process timeout must be positive and finite")
        process = (E2BTerminal if terminal else E2BProcess)(self._gate)
        async with self._gate:
            await process.launch(self._handle, command, options, timeout)
        return process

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

    async def keep_alive(self, milliseconds: float) -> None:
        async with self._gate:
            await self._handle.set_timeout(_duration(milliseconds))

    async def apply_network(
        self, allow_out: Sequence[str], *, public_only: bool = False
    ) -> None:
        if not allow_out and not public_only:
            return
        from e2b import ALL_TRAFFIC

        policy = (
            {"deny_out": list(NON_PUBLIC_IPV4_CIDRS)}
            if public_only
            else {
                "allow_out": list(dict.fromkeys(allow_out)),
                "deny_out": [ALL_TRAFFIC],
            }
        )
        async with self._gate:
            await self._handle.update_network(policy)

    async def _archive_command(self, command: str, timeout: float = 120_000) -> None:
        result = await self.exec(command, {"timeout": timeout})
        if result["exitCode"]:
            raise RuntimeError("E2B could not complete the archive operation")

    async def _cleanup_archive(self, path: str) -> None:
        try:
            await self.delete_file(path)
        except Exception as error:  # noqa: BLE001 - SDK cleanup may report several error types
            _LOGGER.warning("E2B archive cleanup failed (%s)", type(error).__name__)

    async def import_files(self, path: str, archive: AsyncIterable[bytes]) -> None:
        target = quote(str(_archive_path(path)))
        temporary = "/tmp/mol-import-" + uuid4().hex + ".tar"
        try:
            async with (
                safe_import_archive(archive, _MAX_ARCHIVE_BYTES) as data,
                self._gate,
            ):
                await self._handle.files.write(temporary, data, request_timeout=300)
            await self._archive_command(
                f"mkdir -p -- {target} && tar -xf {temporary} -C {target} "
                "--no-same-owner --no-same-permissions"
            )
        finally:
            await self._cleanup_archive(temporary)

    async def export_files(self, path: str) -> AsyncIterable[bytes]:
        source = _archive_path(path)
        temporary = "/tmp/mol-export-" + uuid4().hex + ".tar"
        # Ownership moves to the returned iterator after the sandbox scratch is removed.
        output = SpooledTemporaryFile(max_size=4 * 1024 * 1024)  # noqa: SIM115
        try:
            await self._archive_command(
                f"umask 077 && ulimit -f {_MAX_ARCHIVE_BYTES // 512} && "
                f"tar -cf {temporary} -C {quote(str(source.parent))} -- {quote(source.name)}",
                300_000,
            )
            size = 0
            async with self._gate:
                stream = await self._handle.files.read(
                    temporary, format="stream", request_timeout=300
                )
                async for chunk in stream:
                    size += len(chunk)
                    if size > _MAX_ARCHIVE_BYTES:
                        raise ValueError("E2B archive exceeds the transfer byte limit")
                    output.write(chunk)
            output.seek(0)
        except BaseException:
            output.close()
            raise
        finally:
            await self._cleanup_archive(temporary)

        async def chunks() -> AsyncIterable[bytes]:
            with output:
                while data := output.read(65_536):
                    yield data

        return chunks()

    async def export_archive(
        self, path: str, options: SandboxArchiveExportOptions
    ) -> E2BArchiveDownload:
        source = _archive_path(path)
        max_bytes = options["maxBytes"]
        max_archive = options.get("maxArchiveBytes", max_bytes)
        if any(
            type(value) is not int or not 0 < value <= 2**53 - 1
            for value in (max_bytes, max_archive)
        ):
            raise ValueError("E2B archive ceilings must be positive safe integers")
        seconds = options["timeoutMs"] / 1000
        if not 0 < seconds < math.inf:
            raise ValueError("The E2B archive deadline must be positive and finite")
        deadline = time() + seconds
        temporary = "/tmp/mol-export-" + uuid4().hex + ".tar.gz"
        try:
            script = (
                f"umask 077\n"
                f"bytes=$(du -sb -- {quote(str(source))}) || exit 65\n"
                "bytes=${bytes%%[!0-9]*}\n"
                f'[ "$bytes" -le {max_bytes} ] || exit 65\n'
                f"ulimit -f {max(1, math.ceil(max_archive / 512))} && "
                f"tar -czf {temporary} -C {quote(str(source.parent))} -- {quote(source.name)} && "
                f'[ "$(stat -c %s {temporary})" -le {max_archive} ]'
            )
            await self._archive_command(
                f"timeout --signal=TERM {seconds}s sh -c {quote(script)}",
                options["timeoutMs"] + 5000,
            )
            ttl = math.floor(deadline - time())
            if ttl < 1:
                raise TimeoutError
            async with self._gate:
                url = self._handle.download_url(temporary, use_signature_expiration=ttl)
            parsed = urlsplit(url)
            query = parse_qs(parsed.query)
            expiration = int(query["signature_expiration"][0])
            if (
                parsed.scheme != "https"
                or not parsed.hostname
                or parsed.username is not None
                or parsed.password is not None
                or not query.get("signature")
                or query.get("path") != [temporary]
                or not time() < expiration <= deadline
            ):
                raise ValueError("E2B did not return a bounded file download")
            return E2BArchiveDownload(url, expiration * 1000, self, temporary)
        except asyncio.CancelledError:
            await self._cleanup_archive(temporary)
            raise
        except Exception:  # noqa: BLE001 - never surface SDK errors containing signed URLs
            await self._cleanup_archive(temporary)
            raise RuntimeError(
                "E2B archive preparation or signed download failed"
            ) from None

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
        volume_client: Any = None,
        read_handle_store: E2BReadHandleStore | None = None,
    ) -> None:
        self._api_key = api_key
        self._template = template_id
        self._api_url = api_url
        self._client = client
        self._volume_client = volume_client
        self._read_handle_store = read_handle_store
        self._locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self._read_handles: OrderedDict[str, Any] = OrderedDict()
        self._storage_lock = asyncio.Lock()
        self.preview_port = _port(default_preview_port)
        self.timeout = _duration(default_timeout_ms)
        self._allow_out = tuple(default_allow_out)
        self.hosting_capabilities: ProductionHostingCapabilities = {
            "longLived": False,
            "routable": False,
        }

    def _gate_for(self, sandbox_id: str) -> asyncio.Lock:
        if (gate := self._locks.get(sandbox_id)) is None:
            gate = self._locks[sandbox_id] = asyncio.Lock()
        return gate

    async def _wrap(self, native: Any) -> E2BSandbox:
        await self._remember(native)
        return E2BSandbox(self, native)

    async def _remember(self, native: Any) -> None:
        self._read_handles[native.sandbox_id] = native
        self._read_handles.move_to_end(native.sandbox_id)
        if len(self._read_handles) > 2048:
            self._read_handles.popitem(last=False)
        token = getattr(native, "_envd_access_token", None)
        if self._read_handle_store and isinstance(token, str) and token:
            try:
                await self._read_handle_store.set(
                    native.sandbox_id,
                    json.dumps({"id": native.sandbox_id, "accessToken": token}),
                )
            except Exception as error:  # noqa: BLE001 - a usable local handle remains available
                _LOGGER.debug(
                    "E2B passive handle persistence failed (%s)", type(error).__name__
                )

    async def _restore_read_handle(self, info: Any) -> Any:
        if (
            self._read_handle_store is None
            or not info.sandbox_domain
            or not _DOMAIN.fullmatch(info.sandbox_domain)
        ):
            return None
        payload = await self._read_handle_store.get(info.sandbox_id)
        if payload is None:
            return None
        from e2b import AsyncSandbox
        from e2b.connection_config import ConnectionConfig
        from packaging.version import Version

        parsed = json.loads(payload)
        if (
            not isinstance(parsed, dict)
            or parsed.get("id") != info.sandbox_id
            or not isinstance(token := parsed.get("accessToken"), str)
            or not token
            or "\n" in token
            or "\r" in token
        ):
            raise RuntimeError("Invalid passive E2B file credential")
        return AsyncSandbox(
            sandbox_id=info.sandbox_id,
            sandbox_domain=info.sandbox_domain,
            envd_version=Version(info.envd_version),
            envd_access_token=token,
            connection_config=ConnectionConfig(
                debug=False,
                validate_api_key=False,
                extra_sandbox_headers={
                    "X-Access-Token": token,
                    "E2b-Sandbox-Id": info.sandbox_id,
                    "E2b-Sandbox-Port": str(ConnectionConfig.envd_port),
                },
            ),
        )

    async def _get_info(self, sandbox_id: str) -> Any:
        sdk, credentials = self._sdk()
        return await sdk.get_info(_id(sandbox_id), **credentials)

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
        handle = await sdk.connect(_id(sandbox_id), **options)
        if handle.sandbox_id != sandbox_id:
            raise RuntimeError("E2B returned a different sandbox identifier")
        return handle

    async def create(self, config: SandboxConfig) -> E2BSandbox:
        return await self._create(config)

    async def create_ephemeral(
        self, config: SandboxConfig, timeout_ms: float
    ) -> E2BSandbox:
        """Create a throwaway sandbox with a hard cleanup deadline."""
        return await self._create(config, ephemeral_timeout=_duration(timeout_ms))

    async def _create(
        self,
        config: SandboxConfig,
        *,
        probe: bool = False,
        ephemeral_timeout: int | None = None,
    ) -> E2BSandbox:
        sdk, credentials = self._sdk()
        template = (
            config.get("templateId")
            or self._template
            or os.getenv("E2B_TEMPLATE_ID")
            or "base"
        )
        options: dict[str, Any] = {
            **credentials,
            "timeout": ephemeral_timeout
            or (min(self.timeout, 90) if probe else self.timeout),
            "envs": dict(config.get("env", {})),
            "metadata": {"projectId": config["projectId"], **config.get("labels", {})},
            "lifecycle": {
                "on_timeout": {"action": "kill"}
                if probe or ephemeral_timeout is not None
                else {"action": "pause", "mode": "full"},
                "auto_resume": False,
            },
        }
        if volume := config.get("volumeName"):
            path = config.get("volumeMountPath")
            if (
                not path
                or path == "/"
                or not path.startswith("/")
                or ".." in PurePosixPath(path).parts
            ):
                raise ValueError("E2B volumes require an explicit absolute mount path")
            options["volume_mounts"] = {path: volume}
        if self._allow_out and not probe:
            from e2b import ALL_TRAFFIC

            options["network"] = {
                "allow_out": list(self._allow_out),
                "deny_out": [ALL_TRAFFIC],
            }
        handle = await sdk.create(template, **options)
        return await self._wrap(handle)

    async def verify_egress(self) -> EgressVerdict:
        try:
            sandbox = await self._create(
                {"projectId": "egress-probe-" + uuid4().hex}, probe=True
            )
        except Exception as error:  # noqa: BLE001 - all SDK creation failures are inconclusive
            return {
                "state": "inconclusive",
                "detail": f"E2B could not create a probe ({type(error).__name__}).",
            }

        async def observe(host: str) -> str:
            result = await sandbox.exec(
                f"curl -s -o /dev/null -m 8 -w '%{{http_code}}' https://{host}/",
                {"timeout": 12_000},
            )
            return result["stdout"].strip()

        verdict: EgressVerdict
        try:
            applied = True
            try:
                await sandbox.apply_network([_ALLOWED_PROBE_HOST, "*.npmjs.org"])
            except Exception as error:  # noqa: BLE001 - a failed policy can still reveal open egress
                applied = False
                _LOGGER.debug(
                    "E2B probe policy update failed (%s)", type(error).__name__
                )
            observations = await asyncio.gather(
                observe(_ALLOWED_PROBE_HOST),
                observe(_DENIED_PROBE_HOST),
                observe("1.1.1.1"),
            )
            verdict = classify_egress_probe(*observations)
            if not applied and verdict["state"] != "open":
                verdict = {
                    "state": "inconclusive",
                    "detail": "E2B did not apply the probe policy.",
                }
        except Exception as error:  # noqa: BLE001 - never report a probe execution failure as safe
            verdict = {
                "state": "inconclusive",
                "detail": f"The E2B probe failed ({type(error).__name__}).",
            }
        finally:
            for _ in range(2):
                try:
                    await self.destroy(sandbox.id)
                    break
                except Exception as error:  # noqa: BLE001 - the probe has a kill deadline as a fallback
                    _LOGGER.warning(
                        "E2B probe deletion failed (%s)", type(error).__name__
                    )
            else:
                _LOGGER.warning(
                    "The E2B probe will be reclaimed at its configured kill deadline"
                )
        return verdict

    async def get(self, sandbox_id: str) -> E2BSandbox | None:
        from e2b.exceptions import NotFoundException

        try:
            async with self._gate_for(sandbox_id):
                return await self._wrap(await self._connect(sandbox_id, extend=True))
        except NotFoundException:
            return None

    async def describe(self, sandbox_id: str) -> SandboxDescriptor | None:
        from e2b.exceptions import NotFoundException

        try:
            async with self._gate_for(sandbox_id):
                row = await self._get_info(sandbox_id)
        except NotFoundException:
            return None
        labels = row.metadata or {}
        started = _timestamp(row.started_at)
        mounts = row.volume_mounts or []
        return {
            "id": row.sandbox_id,
            "projectId": labels.get("projectId"),
            "status": _state(row),
            "labels": dict(labels),
            "createdAt": started,
            "startedAt": started,
            "templateRef": row.template_id,
            "volumeName": mounts[0].get("name") if mounts else None,
            "ports": [],
        }

    async def _passive_handle(self, sandbox_id: str) -> Any:
        from e2b.exceptions import NotFoundException

        if sandbox_id not in self._read_handles and self._read_handle_store is None:
            return None
        try:
            info = await self._get_info(sandbox_id)
        except NotFoundException:
            self._read_handles.pop(sandbox_id, None)
            return None
        lifecycle = info.lifecycle or {}
        auto_resume = (
            lifecycle.get("auto_resume")
            if isinstance(lifecycle, Mapping)
            else lifecycle.auto_resume
        )
        if _state(info) == "running" and auto_resume is False:
            if info.sandbox_id != sandbox_id:
                raise RuntimeError("E2B returned a different passive sandbox identity")
            return self._read_handles.get(
                sandbox_id
            ) or await self._restore_read_handle(info)
        return None

    async def read_only(self, sandbox_id: str) -> "E2BReadOnly | None":
        _id(sandbox_id)
        async with self._gate_for(sandbox_id):
            if await self._passive_handle(sandbox_id) is None:
                return None
        return E2BReadOnly(self, sandbox_id)

    async def _rows(self) -> list[Any]:
        sdk, credentials = self._sdk()
        paginator = sdk.list(**credentials)
        rows = []
        while paginator.has_next:
            rows.extend(await paginator.next_items())
        return rows

    def _volumes_sdk(self) -> tuple[Any, dict[str, str]]:
        _, credentials = self._sdk()
        if self._volume_client is not None:
            return self._volume_client, credentials
        from e2b import AsyncVolume

        return AsyncVolume, credentials

    async def _volume(self, name: str) -> Any:
        sdk, credentials = self._volumes_sdk()
        return next(
            (record for record in await sdk.list(**credentials) if record.name == name),
            None,
        )

    async def create_volume(self, name: str) -> None:
        sdk, credentials = self._volumes_sdk()
        async with self._storage_lock:
            if await self._volume(name) is not None:
                return
            try:
                await sdk.create(name, **credentials)
            except Exception as error:
                try:
                    existing = await self._volume(name)
                except Exception as lookup_error:
                    raise error from lookup_error
                if existing is None:
                    raise

    async def volume_exists(self, name: str) -> bool:
        return await self._volume(name) is not None

    async def list_volumes(
        self, options: ListVolumesOptions | None = None
    ) -> list[VolumeInfo]:
        options = options or {}
        sdk, credentials = self._volumes_sdk()
        volumes, sandboxes = await asyncio.gather(sdk.list(**credentials), self._rows())
        mounted = {
            mount["name"]
            for sandbox in sandboxes
            for mount in sandbox.volume_mounts or ()
        }
        results: list[VolumeInfo] = []
        for volume in volumes:
            attached = volume.name in mounted
            if volume.name.startswith(options.get("namePrefix", "")) and (
                "attached" not in options or attached == options["attached"]
            ):
                results.append(
                    {
                        "name": volume.name,
                        "attached": attached,
                        "createdAt": None,
                        "sizeBytes": None,
                    }
                )
        return results

    async def remove_volume(self, name: str) -> None:
        async with self._storage_lock:
            if (volume := await self._volume(name)) is None:
                return
            if any(
                mount.get("name") == name or mount.get("volume_id") == volume.volume_id
                for sandbox in await self._rows()
                for mount in sandbox.volume_mounts or ()
            ):
                raise RuntimeError("An E2B sandbox still uses this volume")
            sdk, credentials = self._volumes_sdk()
            await sdk.destroy(volume.volume_id, **credentials)

    async def commit_template(self, options: CommitTemplateOptions) -> SandboxTemplate:
        sandbox_id = _id(options["sandboxId"])
        template_id = _id(options["templateId"])
        capture = [_archive_path(path) for path in options.get("capturePaths", ())]
        sdk, credentials = self._sdk()
        async with self._storage_lock, self._gate_for(sandbox_id):
            if capture:
                row = await self._get_info(sandbox_id)
                for mount in row.volume_mounts or ():
                    mounted = PurePosixPath(mount["path"])
                    if any(
                        path.is_relative_to(mounted) or mounted.is_relative_to(path)
                        for path in capture
                    ):
                        raise ValueError("E2B snapshots do not capture mounted volumes")
            snapshot = await sdk.create_snapshot(
                sandbox_id, name=template_id, mode="full", **credentials
            )
        template: SandboxTemplate = {
            "id": template_id,
            "ref": snapshot.snapshot_id,
            "createdAt": _timestamp(datetime.now(UTC)) or "",
            "sizeBytes": None,
            "inUse": True,
        }
        if "label" in options:
            template["label"] = options["label"]
        return template

    async def _snapshots(self, name: str | None = None) -> list[Any]:
        sdk, credentials = self._sdk()
        paginator = sdk.list_snapshots(name=name, **credentials)
        results = []
        while paginator.has_next:
            results.extend(await paginator.next_items())
        return results

    @staticmethod
    def _snapshot_template(
        snapshot: Any, sandboxes: Sequence[Any], name: str | None = None
    ) -> SandboxTemplate:
        alias = (snapshot.names[0] if snapshot.names else snapshot.snapshot_id).rsplit(
            "/", 1
        )[-1]
        template_id = name or alias
        in_use = {template_id, alias, snapshot.snapshot_id, *snapshot.names}
        return {
            "id": template_id,
            "ref": snapshot.snapshot_id,
            "createdAt": "",
            "sizeBytes": None,
            "inUse": any(
                row.name in in_use or row.template_id in in_use for row in sandboxes
            ),
        }

    async def get_template(self, template_id: str) -> SandboxTemplate | None:
        snapshots = await self._snapshots(_id(template_id))
        return (
            self._snapshot_template(snapshots[0], await self._rows(), template_id)
            if snapshots
            else None
        )

    async def list_templates(
        self, options: ListTemplatesOptions | None = None
    ) -> list[SandboxTemplate]:
        options = options or {}
        snapshots, sandboxes = await asyncio.gather(self._snapshots(), self._rows())
        return [
            template
            for snapshot in snapshots
            if (template := self._snapshot_template(snapshot, sandboxes))[
                "id"
            ].startswith(options.get("idPrefix", ""))
        ]

    async def remove_template(self, template_id: str) -> None:
        async with self._storage_lock:
            if (template := await self.get_template(template_id)) is None:
                return
            if template["inUse"]:
                raise RuntimeError("An E2B sandbox still uses this template")
            sdk, credentials = self._sdk()
            await sdk.delete_snapshot(template["ref"], **credentials)

    async def list(self, user_id: str) -> list[E2BSandbox]:
        from e2b.exceptions import NotFoundException

        semaphore = asyncio.Semaphore(16)

        async def connect(row: Any) -> E2BSandbox | None:
            if getattr(row.state, "value", row.state) != "running":
                return None
            if user_id and row.metadata.get("userId") != user_id:
                return None
            async with semaphore, self._gate_for(row.sandbox_id):
                try:
                    return await self._wrap(
                        await self._connect(row.sandbox_id, extend=False)
                    )
                except NotFoundException:
                    return None

        return [
            handle
            for handle in await asyncio.gather(
                *(connect(row) for row in await self._rows())
            )
            if handle is not None
        ]

    async def destroy(self, sandbox_id: str) -> None:
        from e2b.exceptions import NotFoundException

        sdk, credentials = self._sdk()
        async with self._gate_for(sandbox_id):
            try:
                await sdk.kill(_id(sandbox_id), **credentials)
            except NotFoundException:
                # A sandbox confirmed absent has already reached the desired state.
                pass
            self._read_handles.pop(sandbox_id, None)


class E2BReadOnly:
    def __init__(self, provider: E2BSandboxProvider, sandbox_id: str) -> None:
        self._provider = provider
        self._id = sandbox_id

    async def read_file_bytes(self, path: str) -> bytes:
        from e2b.exceptions import NotFoundException

        async with self._provider._gate_for(self._id):
            handle = await self._provider._passive_handle(self._id)
            if handle is None:
                raise RuntimeError("Passive E2B file access is unavailable")
            try:
                return bytes(
                    await handle.files.read(path, format="bytes", request_timeout=10)
                )
            except NotFoundException as error:
                raise FileNotFoundError("E2B sandbox file was not found") from error
