"""Expose the pinned Fly Machines lifecycle from the Python bond registry."""

from __future__ import annotations

import asyncio
import ipaddress
import os
import re
from collections.abc import AsyncIterable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from shutil import copyfileobj
from tempfile import NamedTemporaryFile
from time import time
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from molecule_api.bonds.molecule_service import validate_services_url
from molecule_api.bonds.sandbox_archive import safe_import_archive
from molecule_api.code_sandbox import (
    CommitTemplateOptions,
    DirEntry,
    EgressVerdict,
    ExecOptions,
    ExecResult,
    FileChangeEvent,
    ListTemplatesOptions,
    ProductionHostingCapabilities,
    SandboxActivation,
    SandboxArchiveDownload,
    SandboxArchiveExportOptions,
    SandboxArchiveSource,
    SandboxConfig,
    SandboxDescriptor,
    SandboxDirectTransferOptions,
    SandboxIdleAction,
    SandboxQuery,
    SandboxTemplate,
)
from molecule_api.native_node import (
    NativeNodeWorker,
    managed_node_packages,
)

_PACKAGE = "@molecule/api-code-sandbox-flyio"
_MACHINE = re.compile(r"[a-z0-9][a-z0-9-]{0,62}:[a-f0-9]{14}")
_HOST = re.compile(r"(?:[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.)+[a-zA-Z0-9][a-zA-Z0-9-]{0,62}")
_ENVIRONMENT = (
    "NODE_ENV",
    "FLY_ACCESS_TOKEN",
    "FLY_API_HOSTNAME",
    "FLY_API_MIN_REQUEST_GAP_MS",
    "FLY_API_TOKEN",
    "FLY_FIND_MAX_APPS",
    "FLY_ORG_SLUG",
    "FLY_SANDBOX_APP",
    "FLY_SANDBOX_APP_PER_PROJECT",
    "FLY_SANDBOX_APP_PREFIX",
    "FLY_SANDBOX_EGRESS_ALLOWED_PORTS",
    "FLY_SANDBOX_IMAGE",
    "FLY_SANDBOX_PRIVATE_SERVICES",
    "SANDBOX_EGRESS_PROBE_TARGETS",
    "SANDBOX_EGRESS_PROBE_TIMEOUT_MS",
    "SANDBOX_TEMPLATE_BUCKET",
    "SANDBOX_TEMPLATE_ACCESS_KEY_ID",
    "SANDBOX_TEMPLATE_SECRET_ACCESS_KEY",
    "SANDBOX_TEMPLATE_SESSION_TOKEN",
    "SANDBOX_TEMPLATE_FORCE_PATH_STYLE",
    "SANDBOX_TEMPLATE_ENDPOINT",
    "SANDBOX_TEMPLATE_REGION",
    "SANDBOX_TEMPLATE_PREFIX",
    "BUCKET_NAME",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_REGION",
    "AWS_ENDPOINT_URL_S3",
)
_JOURNAL = (
    "begin",
    "assertCreateAllowed",
    "get",
    "forApp",
    "findWorkspace",
    "recordAppProvenance",
    "recordVolume",
    "markVolumeWorkspace",
    "recordAddress",
    "markState",
    "markMachineAdopted",
    "recordMachineCreateOutcome",
    "recordMachineObservation",
    "recordMachineProvenance",
    "markMachineCreateFailed",
    "assertGeneration",
    "retire",
    "authorizeDestruction",
    "reclaimable",
    "forget",
    "withLock",
)


def _id(value: str) -> str:
    if not _MACHINE.fullmatch(value):
        raise ValueError("A Fly sandbox requires its app and Machine identifier")
    return value


def _is_public_lease(url: str) -> bool:
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    if (
        parsed.scheme != "https"
        or not _HOST.fullmatch(host)
        or parsed.username is not None
        or parsed.password is not None
        or parsed.fragment
        or host.endswith((".local", ".internal", ".localhost"))
    ):
        return False
    try:
        return ipaddress.ip_address(host).is_global
    except ValueError:
        return True


@dataclass
class _Transfer:
    source: SandboxArchiveSource
    lease: SandboxArchiveDownload | None = field(default=None, repr=False)


class FlyNativeSandbox:
    def __init__(
        self, provider: FlyMachinesNativeProvider, record: Mapping[str, Any]
    ) -> None:
        self._provider = provider
        self.id = _id(record["id"])
        self.status = record["status"]
        self.preview_url = record["previewUrl"]

    def get_preview_url(self, port: int | None = None) -> str:
        if port is None:
            return self.preview_url
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Fly preview port must be an integer between 1 and 65535")
        app, machine = self.id.split(":", 1)
        return (
            self._provider._preview_template.replace("{app}", app)
            .replace("{machineId}", machine)
            .replace("{port}", str(port))
        )

    async def _call(self, name: str, *values: object, timeout: float = 180) -> Any:
        value = await self._provider._call(
            "sandbox.operation", (self.id, name, values), timeout=timeout
        )
        self.status = value["sandbox"]["status"]
        return value.get("result")

    async def start(self) -> None:
        await self._call("start", timeout=660)

    async def stop(self) -> None:
        await self._call("stop")

    async def sleep(self) -> None:
        await self._call("sleep")

    async def wake(self) -> None:
        await self._call("wake", timeout=660)

    async def set_idle_action(self, action: SandboxIdleAction) -> None:
        await self._call("setIdleAction", action, timeout=660)

    async def exec(
        self, command: str, options: ExecOptions | None = None
    ) -> ExecResult:
        options = options or {}
        budget = options.get("timeout", 60_000) / 1000
        return await self._call("exec", command, options, timeout=max(180, budget + 60))

    async def read_file(self, path: str) -> str:
        return await self._call("readFile", path)

    async def write_file(self, path: str, content: str) -> None:
        await self._call("writeFile", path, content, timeout=660)

    async def read_dir(self, path: str) -> list[DirEntry]:
        return await self._call("readDir", path)

    async def delete_file(self, path: str) -> None:
        await self._call("deleteFile", path)

    def on_file_change(
        self, listener: Callable[[FileChangeEvent], None]
    ) -> Callable[[], None]:
        return lambda: None

    async def import_files(self, path: str, archive: AsyncIterable[bytes]) -> None:
        limit = 512 * 1024 * 1024
        async with safe_import_archive(archive, limit) as data:
            with NamedTemporaryFile(
                prefix="molecule-fly-import-", suffix=".tar"
            ) as staged:
                copyfileobj(data, staged)
                staged.flush()
                await self._provider._call(
                    "sandbox.importFiles", (self.id, path, staged.name), timeout=960
                )

    async def import_files_from(
        self,
        path: str,
        source: SandboxArchiveSource,
        source_path: str,
        options: SandboxDirectTransferOptions,
    ) -> bool:
        if not callable(getattr(source, "export_archive", None)):
            return False
        transfer_id = uuid4().hex
        transfer = self._provider._transfers[transfer_id] = _Transfer(source)
        limits = {key: value for key, value in options.items() if key != "is_cancelled"}
        cancel = options.get("is_cancelled")
        task = asyncio.create_task(
            self._provider._call(
                "sandbox.importFilesFrom",
                (self.id, path, source_path, limits, transfer_id),
                timeout=options["timeoutMs"] / 1000 + 30,
            )
        )
        try:
            while cancel and not task.done():
                if cancel():
                    raise asyncio.CancelledError
                await asyncio.wait({task}, timeout=0.05)
            return await task
        finally:
            if not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            self._provider._transfers.pop(transfer_id, None)
            if transfer.lease is not None:
                await transfer.lease.dispose()


class FlyMachinesNativeProvider:
    name = "flyio"
    supports_regional_egress_reconciliation = True

    def __init__(
        self,
        *,
        node_packages: str | Path | None = None,
        config: Mapping[str, object] | None = None,
        journal: Any = None,
    ) -> None:
        packages = node_packages or managed_node_packages(_PACKAGE, "FLY_NODE_PACKAGES")
        if packages is None:
            raise ValueError("The Fly Machines bond requires its managed Node package")
        self.hosting_capabilities: ProductionHostingCapabilities = {
            "longLived": True,
            "routable": True,
        }
        settings = dict(config or {})
        for key in ("apiUrl", "templateEndpoint"):
            if key in settings:
                settings[key] = validate_services_url(str(settings[key]))
        self.default_idle_action = settings.get("autostop", "off")
        self._preview_template = str(
            settings.get("previewUrlTemplate", "https://{app}.fly.dev")
        )
        self._transfers: dict[str, _Transfer] = {}
        self._journal = journal
        callbacks = {
            "archive.open": self._open_archive,
            "archive.dispose": self._dispose_archive,
        }
        if journal is not None:
            for native_name in _JOURNAL:
                name = re.sub(r"(?<!^)(?=[A-Z])", "_", native_name).lower()
                if method := getattr(journal, name, None):
                    callbacks["journal." + native_name] = (
                        self._with_lock if native_name == "withLock" else method
                    )
                elif native_name != "withLock":
                    raise TypeError(f"The Fly lifecycle journal requires {name}")
        self._worker = NativeNodeWorker(
            "fly_machines_worker.mjs",
            packages,
            {
                "config": settings,
                "environment": {
                    key: os.environ[key] for key in _ENVIRONMENT if key in os.environ
                },
            },
            callbacks,
        )

    async def _call(
        self,
        operation: str,
        args: Sequence[object] = (),
        *,
        timeout: float = 180,
        signal: asyncio.Event | None = None,
    ) -> Any:
        if signal is None:
            return await self._worker.call(operation, args, timeout=timeout)
        if signal.is_set():
            raise asyncio.CancelledError
        action = asyncio.create_task(
            self._worker.call(operation, args, timeout=timeout)
        )
        closed = asyncio.create_task(signal.wait())
        try:
            done, _ = await asyncio.wait(
                {action, closed}, return_when=asyncio.FIRST_COMPLETED
            )
            if closed in done:
                raise asyncio.CancelledError
            return action.result()
        finally:
            for task in (action, closed):
                if not task.done():
                    task.cancel()
            await asyncio.gather(action, closed, return_exceptions=True)

    async def _with_lock(self, attempt: dict[str, object], key: str) -> object:
        async def run(signal: asyncio.Event, generation: int) -> object:
            return await self._call(
                "journal.runLocked", (key, generation), timeout=960, signal=signal
            )

        return await self._journal.with_lock(attempt, run)

    async def _open_archive(
        self, key: str, path: str, options: SandboxArchiveExportOptions
    ) -> dict[str, object]:
        transfer = self._transfers[key]
        lease = await transfer.source.export_archive(path, options)
        transfer.lease = lease
        if not _is_public_lease(lease.url) or not time() * 1000 < lease.expires_at:
            raise ValueError("Fly archive transfer requires a current HTTPS read lease")
        return {"url": lease.url, "expiresAt": lease.expires_at}

    async def _dispose_archive(self, key: str) -> None:
        transfer = self._transfers.get(key)
        if transfer is not None and transfer.lease is not None:
            await transfer.lease.dispose()
            transfer.lease = None

    async def close(self) -> None:
        await self._worker.close()

    async def create(
        self, config: SandboxConfig, signal: asyncio.Event | None = None
    ) -> FlyNativeSandbox:
        return FlyNativeSandbox(
            self, await self._call("create", (config,), timeout=960, signal=signal)
        )

    async def get(self, sandbox_id: str) -> FlyNativeSandbox | None:
        value = await self._call("get", (_id(sandbox_id),))
        return FlyNativeSandbox(self, value) if value else None

    async def list(self, user_id: str) -> list[FlyNativeSandbox]:
        return [
            FlyNativeSandbox(self, value)
            for value in await self._call("list", (user_id,))
        ]

    async def find(self, query: SandboxQuery | None = None) -> list[SandboxDescriptor]:
        return await self._call("find", (query or {},))

    async def destroy(
        self, sandbox_id: str, signal: asyncio.Event | None = None
    ) -> None:
        if signal is None:
            raise ValueError(
                "Fly Machine destruction requires the caller's lifecycle lock"
            )
        await self._call("destroy", (_id(sandbox_id),), timeout=660, signal=signal)

    async def destroy_app(
        self, project_id: str, expected_app: str, signal: asyncio.Event
    ) -> None:
        if self._journal is None:
            raise ValueError("Fly app retirement requires a durable lifecycle journal")
        await self._call(
            "destroyApp", (project_id, expected_app), timeout=660, signal=signal
        )

    async def destroy_attempt(self, attempt_id: str, signal: asyncio.Event) -> None:
        if self._journal is None:
            raise ValueError(
                "Fly attempt retirement requires a durable lifecycle journal"
            )
        await self._call("destroyAttempt", (attempt_id,), timeout=660, signal=signal)

    async def verify_egress(self) -> EgressVerdict:
        return await self._call("verifyEgress", timeout=660)

    async def reconcile_egress_policy(
        self, app: str, recorded_region: str | None = None
    ) -> list[dict[str, object]] | None:
        return await self._call("reconcileEgressPolicy", (app, recorded_region))

    async def reconcile_create_attempts(
        self, options: Mapping[str, object] | None = None
    ) -> dict[str, int]:
        return await self._call(
            "reconcileCreateAttempts", (options or {},), timeout=960
        )

    async def activate(self, sandbox_id: str, options: SandboxActivation) -> None:
        await self._call("activate", (_id(sandbox_id), options), timeout=660)

    async def commit_template(self, options: CommitTemplateOptions) -> SandboxTemplate:
        return await self._call("commitTemplate", (options,), timeout=960)

    async def get_template(self, template_id: str) -> SandboxTemplate | None:
        return await self._call("getTemplate", (template_id,))

    async def list_templates(
        self, options: ListTemplatesOptions | None = None
    ) -> list[SandboxTemplate]:
        return await self._call("listTemplates", (options or {},))

    async def remove_template(self, template_id: str) -> None:
        await self._call("removeTemplate", (template_id,), timeout=660)
