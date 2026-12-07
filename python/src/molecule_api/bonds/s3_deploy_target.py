"""Publish immutable static releases and manifests to an S3-compatible store."""

import asyncio
import inspect
import json
import os
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime
from hashlib import sha256
from typing import Any
from urllib.parse import quote, urlsplit

from molecule_api.bonds.s3_uploads import S3UploadError, S3Uploads, S3UploadsConfig
from molecule_api.deploy_target import (
    DeployRouting,
    DeployTargetHosts,
    DeployTargetPhase,
    DeployTargetRelease,
    DeployTargetRemoveOptions,
    DeployTargetRequest,
    StaticSiteManifest,
    StaticSiteManifestEntry,
)
from molecule_api.secrets import SecretDefinition

_ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_IMMUTABLE = "public, max-age=31536000, immutable"
_CONTENT_TYPES = {
    "html": "text/html; charset=utf-8",
    "htm": "text/html; charset=utf-8",
    "js": "text/javascript; charset=utf-8",
    "mjs": "text/javascript; charset=utf-8",
    "cjs": "text/javascript; charset=utf-8",
    "css": "text/css; charset=utf-8",
    "json": "application/json; charset=utf-8",
    "map": "application/json",
    "webmanifest": "application/manifest+json",
    "xml": "application/xml",
    "rss": "application/rss+xml",
    "atom": "application/atom+xml",
    "txt": "text/plain; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "csv": "text/csv; charset=utf-8",
    "svg": "image/svg+xml",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
    "avif": "image/avif",
    "ico": "image/x-icon",
    "bmp": "image/bmp",
    "woff": "font/woff",
    "woff2": "font/woff2",
    "ttf": "font/ttf",
    "otf": "font/otf",
    "eot": "application/vnd.ms-fontobject",
    "wasm": "application/wasm",
    "mp3": "audio/mpeg",
    "wav": "audio/wav",
    "ogg": "audio/ogg",
    "mp4": "video/mp4",
    "webm": "video/webm",
    "pdf": "application/pdf",
    "zip": "application/zip",
}


@dataclass(frozen=True)
class S3DeployTargetConfig:
    bucket: str
    public_base_url: str
    region: str = "auto"
    endpoint: str | None = None
    credentials: Mapping[str, str] | None = field(default=None, repr=False)
    force_path_style: bool = False
    key_prefix: str = "sites/"
    name: str = "s3"
    connection_timeout_ms: float = 10_000
    socket_timeout_ms: float = 60_000
    concurrency: int = 16


class DeployTargetError(RuntimeError):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def invalid_site_path(path: str) -> str | None:
    if not isinstance(path, str) or not path.startswith("/"):
        return 'must start with "/"'
    if len(path.encode("utf-16-le", errors="surrogatepass")) // 2 > 800:
        return "is longer than 800 characters"
    if path.endswith("/"):
        return "names a directory"
    if "\\" in path:
        return "contains a backslash"
    if _CONTROL.search(path):
        return "contains a control character"
    if any(part in ("", ".", "..") for part in path[1:].split("/")):
        return 'contains an empty, "." or ".." segment'
    return None


def content_type_for(path: str, given: str | None = None) -> str:
    if given and given.strip():
        return given.strip()
    name = path.rsplit("/", 1)[-1]
    extension = name.rpartition(".") if "." in name else ("", "", "")
    return (
        _CONTENT_TYPES.get(extension[-1].lower(), "application/octet-stream")
        if extension[0]
        else "application/octet-stream"
    )


def _validate_id(value: str, label: str) -> None:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise DeployTargetError(f"Invalid {label}.", "invalid-request")


async def _resolve[T](value: T | Awaitable[T]) -> T:
    if inspect.isawaitable(value):
        return await value
    return value


async def _report[T](
    callback: Callable[[T], None | Awaitable[None]] | None, value: T
) -> None:
    if callback:
        with suppress(Exception):
            await _resolve(callback(value))


class S3DeployTarget:
    hosts: DeployTargetHosts = "static-files"
    secret_definitions = (
        SecretDefinition(
            "DEPLOY_TARGET_S3_BUCKET", "Bucket for published static releases."
        ),
        SecretDefinition(
            "DEPLOY_TARGET_S3_PUBLIC_URL", "Public origin of static releases."
        ),
        SecretDefinition(
            "DEPLOY_TARGET_S3_ACCESS_KEY_ID",
            "Access key for the configured bucket.",
            required=False,
        ),
        SecretDefinition(
            "DEPLOY_TARGET_S3_SECRET_ACCESS_KEY",
            "Secret key for the configured bucket.",
            required=False,
        ),
    )

    def __init__(
        self, config: S3DeployTargetConfig | None = None, *, client: Any = None
    ) -> None:
        if config is None:
            access, secret = (
                os.getenv("DEPLOY_TARGET_S3_ACCESS_KEY_ID"),
                os.getenv("DEPLOY_TARGET_S3_SECRET_ACCESS_KEY"),
            )
            config = S3DeployTargetConfig(
                bucket=os.getenv("DEPLOY_TARGET_S3_BUCKET", ""),
                public_base_url=os.getenv("DEPLOY_TARGET_S3_PUBLIC_URL", ""),
                region=os.getenv("DEPLOY_TARGET_S3_REGION") or "auto",
                endpoint=os.getenv("DEPLOY_TARGET_S3_ENDPOINT") or None,
                credentials={"accessKeyId": access, "secretAccessKey": secret}
                if access and secret
                else None,
                force_path_style=os.getenv("DEPLOY_TARGET_S3_FORCE_PATH_STYLE")
                == "true",
            )
        elif not config.bucket or not config.public_base_url:
            raise ValueError(
                "The S3 deploy target requires a bucket and public base URL."
            )
        self.config = config
        self.name = config.name
        self._origin = config.public_base_url.rstrip("/")
        if self._origin:
            base = urlsplit(self._origin)
            if (
                base.scheme not in {"https", "http"}
                or not base.hostname
                or base.username is not None
                or base.query
                or base.fragment
            ):
                raise ValueError(
                    "The S3 public base URL must be an HTTP(S) origin without credentials or a query."
                )
        self._prefix = config.key_prefix.lstrip("/")
        self._storage = S3Uploads(
            S3UploadsConfig(
                bucket=config.bucket,
                endpoint=config.endpoint,
                region=config.region,
                force_path_style=config.force_path_style,
                credentials=config.credentials,
                connection_timeout_ms=config.connection_timeout_ms,
                socket_timeout_ms=config.socket_timeout_ms,
                checksum_algorithm="none",
            ),
            client=client,
        )

    def _ready(self) -> None:
        if not self.config.bucket or not self._origin:
            raise DeployTargetError(
                "Set DEPLOY_TARGET_S3_BUCKET and DEPLOY_TARGET_S3_PUBLIC_URL.",
                "configuration",
            )

    def _public_url(self, key: str) -> str:
        escaped = quote(key, safe="/!~*'()")
        return f"{self._origin}/{escaped}"

    async def _list_keys(self, prefix: str) -> list[str]:
        token = None
        keys: list[str] = []
        while True:
            params: dict[str, Any] = {"ContinuationToken": token} if token else {}
            page = await self._storage._call("list_objects_v2", Prefix=prefix, **params)
            keys.extend(
                item["Key"]
                for item in page.get("Contents", ())
                if item.get("Key", "").startswith(prefix)
            )
            if not page.get("IsTruncated"):
                return keys
            next_token = page.get("NextContinuationToken")
            if not isinstance(next_token, str) or not next_token or next_token == token:
                raise DeployTargetError(
                    "S3 returned an invalid object listing continuation.",
                    "storage-error",
                )
            token = next_token

    async def _delete_keys(self, keys: Sequence[str]) -> None:
        for offset in range(0, len(keys), 1000):
            batch = keys[offset : offset + 1000]
            result = await self._storage._call(
                "delete_objects",
                Delete={"Objects": [{"Key": key} for key in batch], "Quiet": True},
            )
            if result.get("Errors"):
                raise DeployTargetError(
                    f"S3 could not remove {len(result['Errors'])} release objects.",
                    "storage-error",
                )

    async def remove(
        self, site_id: str, options: DeployTargetRemoveOptions | None = None
    ) -> None:
        self._ready()
        _validate_id(site_id, "siteId")
        keep = set((options or {}).get("keepReleaseIds", ()))
        root = f"{self._prefix}{site_id}/"
        keys = await self._list_keys(root)
        await self._delete_keys(
            [key for key in keys if key.removeprefix(root).split("/", 1)[0] not in keep]
        )

    @staticmethod
    def _routing(given: DeployRouting) -> DeployRouting:
        base = (given["basePath"] or "").strip().rstrip("/")
        if base and invalid_site_path(base):
            raise DeployTargetError(
                "Invalid basePath for a static release.", "invalid-request"
            )
        return {"basePath": base or None, "unmatchedPaths": given["unmatchedPaths"]}

    async def deploy(self, request: DeployTargetRequest) -> DeployTargetRelease:
        self._ready()
        site, release = request["siteId"], request["releaseId"]
        _validate_id(site, "siteId")
        _validate_id(release, "releaseId")
        files = request.get("files", ())
        root = f"{self._prefix}{site}/{release}/"
        manifest_path = root + "manifest.json"
        needed: dict[str, StaticSiteManifestEntry] = {}
        byte_count = 0
        for item in files:
            path, data = item["path"], item["body"]
            problem = invalid_site_path(path)
            if (
                problem
                or path in needed
                or len((root + "files" + path).encode()) > 1024
            ):
                raise DeployTargetError(
                    f"Invalid static file path. {problem or 'The path is duplicate or exceeds the S3 key limit.'}",
                    "invalid-request",
                )
            needed[path] = {
                "contentType": content_type_for(path, item.get("contentType")),
                "size": len(data),
                "etag": sha256(data).hexdigest()[:32],
            }
            byte_count += len(data)
        if "/index.html" not in needed:
            raise DeployTargetError(
                "The build output has no /index.html.", "invalid-request"
            )
        routing = self._routing(request["routing"])
        try:
            await self._storage._call("head_object", Key=manifest_path)
        except S3UploadError as error:
            if error.status != 404 and error.code not in {
                "404",
                "NoSuchKey",
                "NotFound",
            }:
                raise
        else:
            raise DeployTargetError(
                "The static release already exists.", "release-exists"
            )
        phase: DeployTargetPhase = "publishing"
        await _report(request.get("onPhase"), phase)
        await _report(
            request.get("log"),
            f"Uploading {len(files)} static release files ({byte_count} bytes).",
        )
        written: list[str] = []
        pending = iter(files)
        failure: Exception | None = None

        async def check_cancelled() -> None:
            cancelled = request.get("isCancelled")
            if cancelled is not None and bool(await _resolve(cancelled())):
                raise DeployTargetError("Deployment cancelled.", "cancelled")

        async def put(key: str, data: bytes, mime: str) -> None:
            try:
                await self._storage._call(
                    "put_object",
                    Key=key,
                    Body=data,
                    ContentType=mime,
                    CacheControl=_IMMUTABLE,
                    IfNoneMatch="*",
                    after=lambda _response: written.append(key),
                )
            except S3UploadError as error:
                if error.status == 412:
                    raise DeployTargetError(
                        "An immutable release object already exists.", "release-exists"
                    ) from None
                raise

        async def upload() -> None:
            nonlocal failure
            while failure is None and (item := next(pending, None)) is not None:
                try:
                    await check_cancelled()
                    path = item["path"]
                    await put(
                        root + "files" + path, item["body"], needed[path]["contentType"]
                    )
                except Exception as error:  # noqa: BLE001 - allow in-flight writes to settle before cleanup
                    if failure is None:
                        failure = error

        try:
            async with asyncio.TaskGroup() as work:
                for _ in range(min(max(1, self.config.concurrency), len(files))):
                    work.create_task(upload())
            if failure is not None:
                raise failure
            await check_cancelled()
            manifest: StaticSiteManifest = {
                "format": "molecule-static-site/1",
                "siteId": site,
                "releaseId": release,
                "publishedAt": datetime.now(UTC)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z"),
                "routing": routing,
                "files": needed,
            }
            await put(
                manifest_path,
                json.dumps(
                    manifest, ensure_ascii=False, separators=(",", ":")
                ).encode(),
                "application/json; charset=utf-8",
            )
        except BaseException:
            try:
                await self._delete_keys(written)
            except (DeployTargetError, S3UploadError):
                await _report(
                    request.get("log"),
                    "S3 could not clean up part of the failed static release.",
                )
            raise
        return {
            "target": self.name,
            "siteId": site,
            "releaseId": release,
            "origin": {
                "kind": "static-files",
                "filesBaseUrl": self._public_url(root + "files/"),
                "manifestUrl": self._public_url(manifest_path),
            },
            "url": None,
            "routing": routing,
            "fileCount": len(files),
            "bytes": byte_count,
        }

    async def close(self) -> None:
        await self._storage.close()
