"""Upload provider contract, safe media types, and download responses."""

import logging
import re
from asyncio import Future, shield
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable
from urllib.parse import quote

from fastapi import Request
from fastapi.responses import StreamingResponse

from molecule_api.bond import BondRegistry
from molecule_api.http import ApiError

BOND_TYPE = "uploads"
logger = logging.getLogger(__name__)
BLOCKED_UPLOAD_TYPES = frozenset(
    {
        "text/html",
        "application/xhtml+xml",
        "application/javascript",
        "text/javascript",
        "application/x-javascript",
        "image/svg+xml",
        "text/xml",
        "application/xml",
    }
)
INLINE_UPLOAD_TYPES = frozenset(
    {"image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "text/plain"}
)


class UploadAbortedError(Exception):
    """The caller canceled an in-progress upload before it became available."""

    def __init__(self) -> None:
        super().__init__("Upload was aborted.")


class UploadRefusedError(ApiError):
    """The storage provider refused the file under the route's upload policy."""


@dataclass(frozen=True)
class FileInfo:
    """Untrusted metadata supplied by a client for an upload."""

    filename: str | None
    encoding: str
    mime_type: str
    allow_active_types: bool = False


@dataclass
class UploadedFile:
    """Metadata and completion state for an upload in progress or already stored."""

    id: str
    fieldname: str
    filename: str
    encoding: str
    mimetype: str
    size: int = 0
    uploaded: bool = False
    location: str | None = None
    completion: Future[None] | None = field(default=None, repr=False, compare=False)

    async def wait(self) -> None:
        """Wait for the upload to finish, fail or be aborted."""
        if self.completion is not None:
            await shield(self.completion)

    def metadata(self) -> dict:
        """Return the file fields safe to encode in an HTTP response or persist."""
        values = {
            "id": self.id,
            "fieldname": self.fieldname,
            "filename": self.filename,
            "encoding": self.encoding,
            "mimetype": self.mimetype,
            "size": self.size,
            "uploaded": self.uploaded,
        }
        if self.location is not None:
            values["location"] = self.location
        return values


@runtime_checkable
class UploadProvider(Protocol):
    """Stream data into storage and manage the resulting opaque upload IDs."""

    def upload(
        self, fieldname: str, stream: AsyncIterable[bytes], info: FileInfo
    ) -> UploadedFile: ...
    async def abort_upload(self, file: UploadedFile) -> None: ...
    async def delete_file(self, id: str) -> None: ...


@runtime_checkable
class ReadableUploadProvider(UploadProvider, Protocol):
    """An upload provider that can serve stored objects back to callers."""

    async def get_file(self, id: str) -> AsyncIterator[bytes] | None: ...


class Uploads:
    """Resolve upload operations through the active application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: UploadProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> UploadProvider:
        return self.bonds.require(BOND_TYPE, as_type=UploadProvider)


@dataclass(frozen=True)
class ReceiveUploadsOptions:
    """Limits and accepted media for a route that receives multipart files."""

    field: str
    max_file_bytes: int = 10 * 1024 * 1024
    max_files: int = 1
    types: tuple[str, ...] | None = None
    required: bool = True
    max_fields: int = 20
    max_field_bytes: int = 64 * 1024
    allow_active_types: bool = False

    def __post_init__(self) -> None:
        if (
            not self.field
            or self.max_file_bytes < 0
            or self.max_files < 1
            or self.max_fields < 0
            or self.max_field_bytes < 0
        ):
            raise ValueError("Invalid multipart upload limits")


@runtime_checkable
class UploadParserProvider(Protocol):
    """A body parser capable of receiving multipart files for a route."""

    async def receive(
        self, request: Request, options: ReceiveUploadsOptions, storage: UploadProvider
    ) -> list[UploadedFile]: ...


def receive_uploads(
    options: ReceiveUploadsOptions,
) -> Callable[[Request], Awaitable[list[UploadedFile]]]:
    """Create a FastAPI dependency backed by the application's upload parser and storage."""

    async def receive(request: Request) -> list[UploadedFile]:
        bonds = request.app.state.bonds
        parser = bonds.require("body-parser", as_type=UploadParserProvider)
        storage = Uploads(bonds).get_provider()
        return await parser.receive(request, options, storage)

    return receive


def get_uploads(request: Request, fieldname: str | None = None) -> list[UploadedFile]:
    """Return uploads still owned by the request, optionally limited to a form field."""
    files = getattr(request.state, "uploads", ())
    return [file for file in files if fieldname is None or file.fieldname == fieldname]


async def discard_uploads(request: Request) -> None:
    """Clean up staged and stored uploads that belong to a refused request."""
    files = getattr(request.state, "uploads", ())
    storage = getattr(request.state, "upload_storage", None)
    if storage is None:
        return
    for file in tuple(files):
        try:
            if not file.uploaded:
                await storage.abort_upload(file)
            await storage.delete_file(file.id)
        except Exception as error:  # noqa: BLE001 - attempt cleanup for every tracked upload
            logger.warning("Upload cleanup did not complete (%s)", type(error).__name__)
        else:
            files.remove(file)


def base_upload_type(mime_type: str) -> str:
    """Strip parameters and case from a declared file type."""
    return mime_type.partition(";")[0].strip().lower()


def is_blocked_upload_type(mime_type: str) -> bool:
    """Recognize active content that cannot be stored by default."""
    media = base_upload_type(mime_type)
    subtype = media.rsplit("/", 1)[-1]
    return (
        media in BLOCKED_UPLOAD_TYPES
        or subtype.endswith("+xml")
        or bool(re.search(r"javascript|ecmascript|jscript|livescript", subtype))
    )


def blocked_type_refusal(info: FileInfo) -> UploadRefusedError | None:
    """Return the standard error for an active content type refused by storage."""
    if info.allow_active_types or not is_blocked_upload_type(info.mime_type):
        return None
    return UploadRefusedError(
        415, "uploads.error.fileTypeBlocked", "This file type cannot be uploaded."
    )


def is_inline_upload_type(mime_type: str) -> bool:
    """Allow only media types suitable for inline rendering."""
    media = base_upload_type(mime_type)
    return media in INLINE_UPLOAD_TYPES or bool(
        re.fullmatch(r"(?:audio|video)/[a-z0-9_.+-]+", media)
    )


def send_upload(
    stream: AsyncIterator[bytes],
    *,
    filename: str | None = None,
    inline: bool = False,
    mime_type: str = "application/octet-stream",
    size: int | None = None,
) -> StreamingResponse:
    """Stream a file with attachment defaults and defensive response headers."""
    show = inline and is_inline_upload_type(mime_type)
    disposition = "inline" if show else "attachment"
    if filename:
        name = (
            filename[:200].encode("utf-16", "surrogatepass").decode("utf-16", "replace")
        )
        fallback = re.sub(r'[^\x20-\x7e]|["\\%]', "_", name)
        disposition += (
            f"; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"
        )
    headers = {
        "Content-Disposition": disposition,
        "Content-Type": base_upload_type(mime_type)
        if show
        else "application/octet-stream",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
    }
    if size is not None:
        headers["Content-Length"] = str(size)
    return StreamingResponse(stream, headers=headers)
