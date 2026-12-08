"""S3-compatible uploads, multipart abort, and Object Lock inspection."""

import asyncio
import logging
import os
import re
from collections.abc import AsyncIterable, AsyncIterator, Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from math import isfinite
from threading import Lock
from typing import Any, Literal, NotRequired, TypedDict
from uuid import uuid4

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from molecule_api.bonds.private_aws import private_aws_request
from molecule_api.js_values import utf16_prefix
from molecule_api.process_lifecycle import (
    LifecycleCheck,
    ProcessLifecycle,
    ShutdownHook,
)
from molecule_api.secrets import SecretDefinition
from molecule_api.uploads import (
    FileInfo,
    UploadAbortedError,
    UploadedFile,
    UploadErrorHandler,
    blocked_type_refusal,
)

_MIN_PART = 5 * 1024 * 1024
_MAX_PART = 5 * 1024 * 1024 * 1024
_FILE_ID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z"
)
_LOGGER = logging.getLogger(__name__)
type RetentionMode = Literal["GOVERNANCE", "COMPLIANCE"]


class S3FileHead(TypedDict):
    bytes: int
    etag: NotRequired[str]
    lastModified: NotRequired[datetime]


class BucketLock(TypedDict):
    enabled: bool
    mode: NotRequired[RetentionMode]
    days: NotRequired[int]
    years: NotRequired[int]


class BucketProtection(TypedDict):
    versioning: Literal["Enabled", "Suspended", "off"]
    objectLock: BucketLock
    checkedAt: str


class ProtectionRequirement(TypedDict):
    mode: RetentionMode
    minDays: float


class ProtectionCheck(TypedDict):
    ok: bool
    reasons: list[str]


@dataclass(frozen=True)
class ObjectLock:
    mode: RetentionMode
    retain_days: float


@dataclass(frozen=True)
class S3UploadsConfig:
    bucket: str
    region: str = "us-east-1"
    endpoint: str | None = None
    force_path_style: bool = False
    credentials: Mapping[str, str] | None = field(default=None, repr=False)
    storage_class: str | None = None
    part_size_bytes: int = _MIN_PART
    key_prefix: str = ""
    object_lock: ObjectLock | None = None
    checksum_algorithm: Literal["CRC32", "CRC32C", "SHA1", "SHA256", "none"] | None = (
        None
    )
    connection_timeout_ms: float = 10_000
    socket_timeout_ms: float = 60_000
    max_attempts: int = 3


class S3UploadError(RuntimeError):
    def __init__(
        self, operation: str, code: str = "service-error", status: int | None = None
    ) -> None:
        super().__init__(
            f"S3 {operation} failed (HTTP {status})."
            if status
            else f"S3 {operation} failed."
        )
        self.code, self.status = code, status


def bucket_protection_meets(
    protection: BucketProtection, want: ProtectionRequirement
) -> ProtectionCheck:
    reasons = []
    versioning = protection["versioning"]
    if versioning != "Enabled":
        reasons.append(f"versioning is {versioning}, not Enabled")
    lock = protection["objectLock"]
    if not lock["enabled"]:
        reasons.append("object lock is not enabled on the bucket")
    else:
        mode = lock.get("mode")
        if not mode:
            reasons.append("the bucket has no default retention rule")
        elif want["mode"] == "COMPLIANCE" and mode != "COMPLIANCE":
            reasons.append(f"default retention mode is {mode}, COMPLIANCE is required")
        days = lock.get("days", 0) + lock.get("years", 0) * 365
        if mode and days < want["minDays"]:
            reasons.append(
                f"default retention is {days} days, at least {want['minDays']} are required"
            )
    return {"ok": not reasons, "reasons": reasons}


def _env_timeout(name: str, default: float) -> float:
    try:
        value = float(os.getenv(name, ""))
    except ValueError:
        return default
    return value if isfinite(value) and value > 0 else default


def config_from_env() -> S3UploadsConfig:
    return S3UploadsConfig(
        bucket=os.getenv("AWS_S3_BUCKET") or os.getenv("BUCKET_NAME") or "",
        region=os.getenv("AWS_S3_REGION") or os.getenv("AWS_REGION") or "us-east-1",
        endpoint=os.getenv("AWS_S3_ENDPOINT") or os.getenv("AWS_ENDPOINT_URL_S3"),
        force_path_style=os.getenv("AWS_S3_FORCE_PATH_STYLE") == "true",
        connection_timeout_ms=_env_timeout("AWS_S3_CONNECTION_TIMEOUT_MS", 10_000),
        socket_timeout_ms=_env_timeout("AWS_S3_SOCKET_TIMEOUT_MS", 60_000),
    )


@dataclass
class _Transfer:
    file: UploadedFile
    bucket: str
    task: asyncio.Task[None] | None = None
    upload_id: str | None = None
    published: bool = False


class S3Uploads:
    secret_definitions = (
        SecretDefinition(
            "AWS_ACCESS_KEY_ID",
            "AWS access key ID — Create an IAM user with the needed policy (SES/S3/SQS) and create an access key under Security credentials.",
            help_url="https://console.aws.amazon.com/iam/",
            example="AKIA...",
        ),
        SecretDefinition(
            "AWS_SECRET_ACCESS_KEY",
            "AWS secret access key — Shown once when creating the IAM access key — store it immediately.",
            help_url="https://console.aws.amazon.com/iam/",
        ),
        SecretDefinition(
            "AWS_S3_BUCKET",
            "S3 bucket name — Name of the S3 bucket to store uploads in (create one in the S3 console).",
            help_url="https://console.aws.amazon.com/s3/",
            example="my-app-uploads",
        ),
        SecretDefinition(
            "AWS_S3_REGION",
            "S3 bucket region — The AWS region of your uploads bucket.",
            required=False,
            example="us-east-1",
            default="us-east-1",
        ),
        SecretDefinition(
            "AWS_S3_ENDPOINT",
            "S3 endpoint override — Endpoint URL for S3-compatible stores (MinIO, Cloudflare R2, DigitalOcean Spaces) — molecule's managed storage sets this automatically; leave empty for real AWS S3.",
            required=False,
            example="http://localhost:9000",
        ),
        SecretDefinition(
            "AWS_S3_FORCE_PATH_STYLE",
            "S3 path-style addressing — Set to 'true' for MinIO-style path addressing (http://host/bucket instead of virtual-hosted buckets); set automatically by molecule's managed storage. Leave unset for real AWS S3.",
            required=False,
            example="true",
        ),
    )

    def __init__(
        self, config: S3UploadsConfig | None = None, *, client: Any = None
    ) -> None:
        self._configured = config
        config = self.config
        if len(config.key_prefix.encode("utf-8")) + 36 > 1024:
            raise ValueError("S3 key prefix is too long.")
        if not _MIN_PART <= config.part_size_bytes <= _MAX_PART:
            raise ValueError("S3 multipart part size must be between 5 MiB and 5 GiB.")
        if config.object_lock is not None and (
            config.object_lock.mode not in ("COMPLIANCE", "GOVERNANCE")
            or not isfinite(config.object_lock.retain_days)
            or config.object_lock.retain_days <= 0
            or config.checksum_algorithm == "none"
        ):
            raise ValueError(
                "S3 Object Lock requires a positive retention period, a retention mode, and a checksum."
            )
        self._client = client
        self._client_lock = Lock()
        self._pending: dict[str, _Transfer] = {}

    @classmethod
    def from_environment(cls) -> "S3Uploads":
        return cls()

    @property
    def config(self) -> S3UploadsConfig:
        return self._configured if self._configured is not None else config_from_env()

    def register_upload_lifecycle(self, lifecycle: ProcessLifecycle) -> bool:
        lifecycle.register_readiness_check(
            LifecycleCheck(
                "storage",
                self.ping,
                timeout_ms=2000,
                critical=False,
                description="S3 bucket answers a HEAD request",
            )
        )
        lifecycle.register_shutdown_hook(
            ShutdownHook("storage", self._close_if_created, order=30, timeout_ms=5000)
        )
        return True

    @property
    def bucket(self) -> str:
        return self.config.bucket

    @property
    def client(self) -> Any:
        config = self.config
        with self._client_lock, private_aws_request():
            if self._client is None:
                credentials = config.credentials or {}
                self._client = boto3.session.Session().client(
                    "s3",
                    region_name=config.region or "us-east-1",
                    endpoint_url=config.endpoint,
                    aws_access_key_id=credentials.get("accessKeyId"),
                    aws_secret_access_key=credentials.get("secretAccessKey"),
                    aws_session_token=credentials.get("sessionToken"),
                    config=Config(
                        connect_timeout=config.connection_timeout_ms / 1000,
                        read_timeout=config.socket_timeout_ms / 1000,
                        retries={
                            "total_max_attempts": config.max_attempts,
                            "mode": "standard",
                        },
                        s3={"addressing_style": "path"}
                        if config.force_path_style
                        else {},
                        request_checksum_calculation="when_required"
                        if config.checksum_algorithm == "none"
                        else None,
                    ),
                )
            return self._client

    def _valid(self, object_id: str) -> bool:
        return (
            object_id.startswith(self.config.key_prefix)
            and len(object_id.encode("utf-8")) <= 1024
            and bool(_FILE_ID.fullmatch(object_id[len(self.config.key_prefix) :]))
        )

    def _sync(self, operation: str, **params: Any) -> dict[str, Any]:
        bucket = params.pop("Bucket") if "Bucket" in params else self.bucket
        if not bucket:
            raise ValueError("AWS_S3_BUCKET is required for S3 uploads.")
        try:
            with private_aws_request():
                return getattr(self.client, operation)(Bucket=bucket, **params)
        except ClientError as error:
            metadata = error.response.get("ResponseMetadata", {})
            code = error.response.get("Error", {}).get("Code")
            known = {
                "404",
                "NoSuchKey",
                "NoSuchBucket",
                "NotFound",
                "ObjectLockConfigurationNotFoundError",
            }
            raise S3UploadError(
                operation,
                code if code in known else "service-error",
                metadata.get("HTTPStatusCode"),
            ) from None
        except (BotoCoreError, OSError, ValueError, TypeError):
            raise S3UploadError(operation) from None

    async def _call(
        self,
        operation: str,
        *,
        after: Callable[[dict[str, Any]], None] | None = None,
        **params: Any,
    ) -> dict[str, Any]:
        request = asyncio.create_task(
            asyncio.to_thread(self._sync, operation, **params)
        )
        try:
            result = await asyncio.shield(request)
        except asyncio.CancelledError:
            with suppress(S3UploadError):
                settled = await request
                if after is not None:
                    after(settled)
            raise
        if after is not None:
            after(result)
        return result

    def upload(
        self,
        fieldname: str,
        stream: AsyncIterable[bytes],
        info: FileInfo,
        on_error: UploadErrorHandler | None = None,
    ) -> UploadedFile:
        refusal = blocked_type_refusal(info)
        if refusal is not None and on_error is None:
            raise refusal
        bucket = self.bucket
        if refusal is None and not bucket:
            raise ValueError("AWS_S3_BUCKET is required for S3 uploads.")
        loop = asyncio.get_running_loop()
        file = UploadedFile(
            self.config.key_prefix + str(uuid4()),
            fieldname,
            utf16_prefix(info.filename or "", 1023),
            utf16_prefix(info.encoding, 1023),
            utf16_prefix(info.mime_type, 255),
            completion=loop.create_future() if refusal is None else None,
        )
        if on_error is not None:
            if refusal is not None:
                on_error(refusal)
                return file
            file.report_failure_to(on_error)
        state = _Transfer(file, bucket)
        state.task = loop.create_task(self._store(state, stream))
        self._pending[file.id] = state
        state.task.add_done_callback(lambda _: self._pending.pop(file.id, None))
        return file

    def _upload_params(self, file: UploadedFile) -> dict[str, Any]:
        options: dict[str, Any] = {
            "Key": file.id,
            "ContentType": file.mimetype,
            "ContentDisposition": "attachment",
        }
        if self.config.storage_class:
            options["StorageClass"] = self.config.storage_class
        if self.config.object_lock:
            options.update(
                ObjectLockMode=self.config.object_lock.mode,
                ObjectLockRetainUntilDate=datetime.now(UTC)
                + timedelta(days=self.config.object_lock.retain_days),
            )
        checksum = self.config.checksum_algorithm or (
            "CRC32" if self.config.object_lock else None
        )
        if checksum and checksum != "none":
            options["ChecksumAlgorithm"] = checksum
        return options

    async def _store(self, state: _Transfer, stream: AsyncIterable[bytes]) -> None:
        file = state.file
        completion = file.completion
        assert completion is not None
        pending = bytearray()
        parts: list[dict[str, Any]] = []
        part_size = self.config.part_size_bytes
        params = {"Bucket": state.bucket, **self._upload_params(file)}
        checksums = (
            "ChecksumCRC32",
            "ChecksumCRC32C",
            "ChecksumSHA1",
            "ChecksumSHA256",
            "ChecksumCRC64NVME",
        )

        def started(reply: Mapping[str, Any]) -> None:
            state.upload_id = reply["UploadId"]

        def published(result: Mapping[str, Any]) -> None:
            state.published = True
            location = result.get("Location")
            if isinstance(location, str):
                file.location = location

        async def send_part() -> None:
            if len(parts) == 10_000:
                raise ValueError("The file exceeds the S3 multipart size limit.")
            if state.upload_id is None:
                await self._call("create_multipart_upload", after=started, **params)
            options: dict[str, Any] = {
                "Bucket": state.bucket,
                "Key": file.id,
                "UploadId": state.upload_id,
                "PartNumber": len(parts) + 1,
                "Body": bytes(pending),
            }
            if "ChecksumAlgorithm" in params:
                options["ChecksumAlgorithm"] = params["ChecksumAlgorithm"]
            result = await self._call("upload_part", **options)
            parts.append(
                {
                    "ETag": result["ETag"],
                    "PartNumber": len(parts) + 1,
                    **{name: result[name] for name in checksums if name in result},
                }
            )
            pending.clear()

        try:
            async for chunk in stream:
                file.size += len(chunk)
                remaining = memoryview(chunk)
                while remaining:
                    if len(pending) == part_size:
                        await send_part()
                    size = min(len(remaining), part_size - len(pending))
                    pending.extend(remaining[:size])
                    remaining = remaining[size:]
            if state.upload_id is None:
                await self._call(
                    "put_object", after=published, Body=bytes(pending), **params
                )
            else:
                if pending:
                    await send_part()
                await self._call(
                    "complete_multipart_upload",
                    after=published,
                    Bucket=state.bucket,
                    Key=file.id,
                    UploadId=state.upload_id,
                    MultipartUpload={"Parts": parts},
                )
        except (Exception, asyncio.CancelledError) as error:  # noqa: BLE001 - abort partial uploads for any failed stream or request.
            await self._cleanup(state)
            if not completion.done():
                completion.set_exception(
                    UploadAbortedError()
                    if isinstance(error, asyncio.CancelledError)
                    else error
                )
        else:
            file.uploaded = True
            if not completion.done():
                completion.set_result(None)

    async def _cleanup(self, state: _Transfer) -> None:
        try:
            if state.published:
                await self._call(
                    "delete_object", Bucket=state.bucket, Key=state.file.id
                )
            elif state.upload_id is not None:
                await self._call(
                    "abort_multipart_upload",
                    Bucket=state.bucket,
                    Key=state.file.id,
                    UploadId=state.upload_id,
                )
        except S3UploadError:
            _LOGGER.warning("S3 could not remove a partial upload")

    async def abort_upload(self, file: UploadedFile) -> None:
        state = self._pending.get(file.id)
        if state is None or (task := state.task) is None or task.done():
            return
        if not task.cancelling():
            task.cancel()
        with suppress(asyncio.CancelledError):
            await asyncio.shield(task)
        if file.completion is not None and not file.completion.done():
            file.completion.set_exception(UploadAbortedError())

    async def delete_file(self, id: str) -> None:
        if self._valid(id):
            await self._call("delete_object", Key=id)

    async def get_file(self, id: str) -> AsyncIterator[bytes] | None:
        if not self._valid(id):
            return None
        try:
            response = await self._call("get_object", Key=id)
        except S3UploadError as error:
            if error.code == "NoSuchKey":
                return None
            raise
        source = response.get("Body")
        if source is None:
            return None

        async def stream() -> AsyncIterator[bytes]:
            try:
                while chunk := await asyncio.to_thread(source.read, 64 * 1024):
                    yield chunk
            except (BotoCoreError, OSError):
                raise S3UploadError("read object") from None
            finally:
                await asyncio.to_thread(source.close)

        return stream()

    async def head_file(self, id: str) -> S3FileHead | None:
        if not self._valid(id):
            return None
        try:
            response = await self._call("head_object", Key=id)
        except S3UploadError as error:
            if error.code not in {"404", "NotFound", "NoSuchKey"}:
                raise
            try:
                await self.ping()
            except S3UploadError as bucket:
                if bucket.code in {"404", "NotFound", "NoSuchBucket"}:
                    raise S3UploadError("head bucket", "NoSuchBucket", 404) from None
            return None
        result: S3FileHead = {"bytes": response.get("ContentLength", 0)}
        if isinstance(value := response.get("ETag"), str):
            result["etag"] = value
        if isinstance(last := response.get("LastModified"), datetime):
            result["lastModified"] = last
        return result

    async def describe_bucket_protection(self) -> BucketProtection:
        bucket = self.bucket
        response = await self._call("get_bucket_versioning", Bucket=bucket)
        versioning = response.get("Status")
        lock: BucketLock = {"enabled": False}
        try:
            response = await self._call("get_object_lock_configuration", Bucket=bucket)
        except S3UploadError as error:
            if error.code != "ObjectLockConfigurationNotFoundError" and not (
                error.status == 404 and error.code != "NoSuchBucket"
            ):
                raise
        else:
            settings = response.get("ObjectLockConfiguration") or {}
            retention = (settings.get("Rule") or {}).get("DefaultRetention") or {}
            lock["enabled"] = settings.get("ObjectLockEnabled") == "Enabled"
            if (mode := retention.get("Mode")) in ("GOVERNANCE", "COMPLIANCE"):
                lock["mode"] = mode
            if isinstance(days := retention.get("Days"), int):
                lock["days"] = days
            if isinstance(years := retention.get("Years"), int):
                lock["years"] = years
        return {
            "versioning": versioning
            if versioning in ("Enabled", "Suspended")
            else "off",
            "objectLock": lock,
            "checkedAt": datetime.now(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
        }

    async def ping(self) -> None:
        await self._call("head_bucket")

    async def _close_if_created(self) -> None:
        if self._client is not None or self._pending:
            await self.close()

    def _disconnect_client(self) -> None:
        with self._client_lock:
            client = self._client
            self._client = None
        if client is not None:
            client.close()

    async def close(self) -> None:
        await asyncio.gather(
            *(self.abort_upload(state.file) for state in tuple(self._pending.values()))
        )
        await asyncio.to_thread(self._disconnect_client)
