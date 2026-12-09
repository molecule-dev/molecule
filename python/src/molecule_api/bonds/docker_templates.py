"""Image templates that capture selected paths from a Docker sandbox."""

import asyncio
import io
import json
import logging
import posixpath
import re
import tarfile
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import PurePosixPath
from typing import Any
from urllib.parse import quote
from uuid import uuid4

from molecule_api.bonds.docker_sandbox_engine import (
    DockerSandboxError,
    SandboxDockerEngine,
)
from molecule_api.code_sandbox import (
    CommitTemplateOptions,
    ListTemplatesOptions,
    SandboxTemplate,
)

_TEMPLATE_ID = re.compile(r"[A-Za-z0-9_][A-Za-z0-9._-]{0,110}")
_ENGINE_ID = re.compile(r"[0-9a-f]{12,64}")
_INVALID_PATH = re.compile(r"""[\x00'"\x60$\\\n]""")
_ARCHIVE_LIMIT = 64 * 1024 * 1024
_LOGGER = logging.getLogger(__name__)


def _tag(value: str) -> str:
    if not _TEMPLATE_ID.fullmatch(value):
        raise ValueError("The sandbox template ID is not a valid Docker tag")
    return value


def _capture_path(value: str) -> PurePosixPath:
    path = PurePosixPath(value)
    if (
        path.anchor != "/"
        or len(path.parts) < 2
        or path.parts[1] in {"dev", "proc", "sys"}
        or ".." in path.parts
        or _INVALID_PATH.search(value)
    ):
        raise ValueError(
            "A sandbox template capture path must be an absolute file or directory"
        )
    return path


def _safe_archive(data: bytes, root_name: str) -> bytes:
    """Remove privileged modes and keep archive links within the captured tree."""
    target = io.BytesIO()
    expanded = 0
    with (
        tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as incoming,
        tarfile.open(fileobj=target, mode="w") as outgoing,
    ):
        for item in incoming:
            path = PurePosixPath(item.name)
            if (
                path.is_absolute()
                or not path.parts
                or path.parts[0] != root_name
                or ".." in path.parts
            ):
                raise ValueError(
                    "A sandbox template archive contains an unexpected path"
                )
            if item.issym() or item.islnk():
                destination = posixpath.normpath(
                    posixpath.join(str(path.parent), item.linkname)
                    if item.issym()
                    else item.linkname
                )
                linked = PurePosixPath(destination)
                if (
                    linked.is_absolute()
                    or not linked.parts
                    or linked.parts[0] != root_name
                ):
                    raise ValueError(
                        "A sandbox template archive link leaves the captured path"
                    )
            elif not (item.isdir() or item.isfile()):
                raise ValueError(
                    "A sandbox template archive contains an unsupported file"
                )
            expanded += item.size
            if expanded > _ARCHIVE_LIMIT:
                raise ValueError(
                    "The expanded sandbox template archive exceeds its byte limit"
                )
            item.mode &= 0o0777
            item.pax_headers = {}
            outgoing.addfile(
                item, incoming.extractfile(item) if item.isfile() else None
            )
    return target.getvalue()


class DockerTemplates:
    def __init__(
        self,
        engine: SandboxDockerEngine,
        *,
        base_image: str,
        repository: str,
        registry: str | None,
        registry_auth: str | None,
        scope_label: str,
        scope: str,
    ) -> None:
        self.engine = engine
        self.base_image = base_image
        self.repository = repository
        self.registry = registry
        self._registry_auth = registry_auth or ""
        self._scope_label = scope_label
        self._scope = scope
        self._lock = asyncio.Lock()

    def _ref(self, template_id: str) -> str:
        return f"{self.repository}:{_tag(template_id)}"

    def _remote(self) -> str:
        if not self.registry:
            raise ValueError(
                "Set template_registry to a Docker registry host to share sandbox templates"
            )
        return f"{self.registry.rstrip('/')}/{self.repository}"

    async def _image(self, ref: str) -> Mapping[str, Any] | None:
        try:
            return await self.engine.json(
                "GET", f"/images/{quote(ref, safe='')}/json", "inspect template image"
            )
        except DockerSandboxError as error:
            if error.status == 404:
                return None
            raise

    async def _used_images(self) -> set[str] | None:
        try:
            containers = await self.engine.json(
                "GET",
                "/containers/json",
                "list containers using templates",
                params={"all": "true"},
            )
        except DockerSandboxError:
            return None
        return (
            {
                value.removeprefix("sha256:")
                for item in containers
                for value in (item.get("Image"), item.get("ImageID"))
                if isinstance(value, str) and value
            }
            if isinstance(containers, list)
            else None
        )

    def _template(
        self,
        image: Mapping[str, Any],
        ref: str,
        labels: Mapping[str, str],
        used: set[str] | None,
    ) -> SandboxTemplate:
        image_id = (image.get("Id") or "").removeprefix("sha256:")
        created = image.get("Created") or ""
        if isinstance(created, (int, float)):
            created = (
                datetime.fromtimestamp(created, UTC)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z")
            )
        result: SandboxTemplate = {
            "id": labels.get("molecule.template.id", ref.rsplit(":", 1)[1]),
            "ref": ref,
            "createdAt": created,
            "sizeBytes": image["Size"] if type(image.get("Size")) is int else None,
            "inUse": used is None
            or ref in used
            or bool(
                image_id
                and any(
                    image_id.startswith(value) or value.startswith(image_id)
                    for value in used
                )
            ),
        }
        if label := labels.get("molecule.template.label"):
            result["label"] = label
        return result

    async def get(self, template_id: str) -> SandboxTemplate | None:
        ref = self._ref(template_id)
        image = await self._image(ref)
        if image is None:
            return None
        labels = (image.get("Config") or {}).get("Labels") or {}
        if labels.get(self._scope_label) != self._scope:
            return None
        return self._template(image, ref, labels, await self._used_images())

    async def list(
        self, options: ListTemplatesOptions | None = None
    ) -> list[SandboxTemplate]:
        images = await self.engine.json(
            "GET",
            "/images/json",
            "list template images",
            params={"filters": json.dumps({"reference": [f"{self.repository}:*"]})},
        )
        used = await self._used_images()
        prefix = (options or {}).get("idPrefix", "")
        templates = []
        for image in images:
            labels = image.get("Labels") or {}
            if labels.get(self._scope_label) != self._scope:
                continue
            for ref in image.get("RepoTags") or ():
                if ref.startswith(f"{self.repository}:"):
                    template = self._template(image, ref, labels, used)
                    if template["id"].startswith(prefix):
                        templates.append(template)
        return templates

    async def _exec(self, container: str, argv: Sequence[str]) -> None:
        opened = await self.engine.json(
            "POST",
            f"/containers/{container}/exec",
            "prepare template capture",
            body={"Cmd": list(argv), "AttachStdout": True, "AttachStderr": True},
        )
        exec_id = opened.get("Id", "")
        if not _ENGINE_ID.fullmatch(exec_id):
            raise DockerSandboxError("read template exec ID", None)
        await self.engine.bytes(
            "POST",
            f"/exec/{exec_id}/start",
            "run template capture step",
            body={"Detach": False, "Tty": False},
        )
        result = await self.engine.json(
            "GET", f"/exec/{exec_id}/json", "check template capture step"
        )
        if result.get("ExitCode") != 0:
            raise DockerSandboxError("prepare template archive destination", None)

    async def commit(self, options: CommitTemplateOptions) -> SandboxTemplate:
        template_id = options["templateId"]
        ref = self._ref(template_id)
        paths = [_capture_path(value) for value in options.get("capturePaths", ())]
        source = options["sandboxId"]
        if not _ENGINE_ID.fullmatch(source):
            raise ValueError("A sandbox template requires a valid source container ID")
        async with self._lock:
            current = await self._image(ref)
            if (
                current
                and ((current.get("Config") or {}).get("Labels") or {}).get(
                    self._scope_label
                )
                != self._scope
            ):
                raise ValueError(
                    "The requested template tag is owned by another sandbox scope"
                )
            labels = {
                self._scope_label: self._scope,
                "molecule.template.id": template_id,
            }
            if label := options.get("label"):
                labels["molecule.template.label"] = label
            created = await self.engine.json(
                "POST",
                "/containers/create",
                "create isolated template capture",
                body={
                    "Image": self.base_image,
                    "Cmd": ["tail", "-f", "/dev/null"],
                    "Labels": labels,
                    "HostConfig": {
                        "NetworkMode": "none",
                        "CapDrop": ["ALL"],
                        "SecurityOpt": ["no-new-privileges"],
                        "Memory": 2 * 1024**3,
                        "MemorySwap": 2 * 1024**3,
                        "PidsLimit": 256,
                    },
                },
                params={"name": f"molecule-template-capture-{uuid4().hex}"},
            )
            capture = created.get("Id", "")
            if not _ENGINE_ID.fullmatch(capture):
                raise DockerSandboxError("read template capture ID", None)
            try:
                await self.engine.bytes(
                    "POST", f"/containers/{capture}/start", "start template capture"
                )
                for path in paths:
                    parent = str(path.parent)
                    await self._exec(capture, ("mkdir", "-p", "--", parent))
                    raw = await self.engine.bytes(
                        "GET",
                        f"/containers/{source}/archive",
                        "read template archive",
                        params={"path": str(path)},
                        maximum=_ARCHIVE_LIMIT,
                    )
                    clean = await asyncio.to_thread(_safe_archive, raw, path.name)
                    await self.engine.bytes(
                        "PUT",
                        f"/containers/{capture}/archive",
                        "write template archive",
                        content=clean,
                        headers={"Content-Type": "application/x-tar"},
                        params={"path": parent, "noOverwriteDirNonDir": "true"},
                    )
                params = {
                    "container": capture,
                    "repo": self.repository,
                    "tag": template_id,
                    "pause": "false",
                }
                if label:
                    params["comment"] = label
                await self.engine.json(
                    "POST", "/commit", "commit template image", params=params
                )
            finally:
                try:
                    await self.engine.bytes(
                        "DELETE",
                        f"/containers/{capture}",
                        "remove isolated template capture",
                        params={"force": "true"},
                        acceptable=(404,),
                    )
                except DockerSandboxError:
                    _LOGGER.warning(
                        "Docker template capture cleanup could not be confirmed"
                    )
            template = await self.get(template_id)
            if template is None:
                raise DockerSandboxError("read back template image", None)
            return template

    async def remove(self, template_id: str) -> None:
        async with self._lock:
            template = await self.get(template_id)
            if template is None:
                return
            if template["inUse"]:
                raise ValueError("The template is still used by a sandbox")
            await self.engine.bytes(
                "DELETE",
                f"/images/{quote(template['ref'], safe='')}",
                "remove template image",
                acceptable=(404,),
            )

    async def _tag_image(self, source: str, destination: str, tag: str) -> None:
        await self.engine.bytes(
            "POST",
            f"/images/{quote(source, safe='')}/tag",
            "tag template image",
            params={"repo": destination, "tag": tag},
        )

    async def _registry_operation(
        self, path: str, operation: str, params: Mapping[str, str]
    ) -> bool:
        try:
            payload = await self.engine.bytes(
                "POST",
                path,
                operation,
                params=params,
                headers={"X-Registry-Auth": self._registry_auth},
                maximum=8 * 1024 * 1024,
            )
        except DockerSandboxError as error:
            if error.status == 404:
                return False
            raise
        for line in payload.splitlines():
            try:
                detail = json.loads(line)
            except ValueError:
                raise DockerSandboxError(operation, None) from None
            if message := detail.get("error"):
                if (
                    "manifest unknown" in message.lower()
                    or "not found" in message.lower()
                ):
                    return False
                raise DockerSandboxError(operation, None)
        return True

    async def publish(self, template_id: str) -> None:
        remote = self._remote()
        template = await self.get(template_id)
        if template is None:
            raise ValueError("The template does not exist locally")
        await self._tag_image(template["ref"], remote, template_id)
        if not await self._registry_operation(
            f"/images/{quote(remote, safe='')}/push",
            "push template image",
            {"tag": template_id},
        ):
            raise DockerSandboxError("push template image", 404)

    async def fetch(self, template_id: str) -> SandboxTemplate | None:
        remote = self._remote()
        _tag(template_id)
        if not await self._registry_operation(
            "/images/create",
            "pull template image",
            {"fromImage": remote, "tag": template_id},
        ):
            return None
        ref = f"{remote}:{template_id}"
        image = await self._image(ref)
        if (
            image is None
            or ((image.get("Config") or {}).get("Labels") or {}).get(self._scope_label)
            != self._scope
        ):
            raise ValueError("The registry image is outside this sandbox scope")
        async with self._lock:
            current = await self._image(self._ref(template_id))
            if (
                current
                and ((current.get("Config") or {}).get("Labels") or {}).get(
                    self._scope_label
                )
                != self._scope
            ):
                raise ValueError(
                    "The requested template tag is owned by another sandbox scope"
                )
            await self._tag_image(ref, self.repository, template_id)
            return await self.get(template_id)
