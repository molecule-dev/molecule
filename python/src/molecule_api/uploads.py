"""Upload provider contract, safe media types, and download responses."""

import logging
import re
from asyncio import Future, shield
from collections.abc import (
    AsyncIterable,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from dataclasses import dataclass, field
from typing import Protocol, cast, runtime_checkable
from urllib.parse import quote

from fastapi import Request
from fastapi.responses import StreamingResponse

from molecule_api.bond import BondRegistry
from molecule_api.http import ApiError
from molecule_api.i18n import I18n
from molecule_api.process_lifecycle import ProcessLifecycle

BOND_TYPE = "uploads"
_UPLOAD_FACTORY = "body-parser:upload-factory"
DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024
DEFAULT_MAX_FIELDS = 20
DEFAULT_MAX_FIELD_BYTES = 64 * 1024
_MAX_FILENAME_UNITS = 200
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


type UploadErrorHandler = Callable[[BaseException], None]


class UploadAbortedError(Exception):
    """The caller canceled an in-progress upload before it became available."""

    def __init__(self) -> None:
        super().__init__("Upload was aborted.")


class UploadRefusedError(ApiError):
    """The storage provider refused the file under the route's upload policy."""

    def __init__(
        self,
        status: int,
        key: str,
        message: str,
        *,
        values: Mapping[str, str | int] | None = None,
    ) -> None:
        super().__init__(status, key, message)
        self.values = values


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

    def report_failure_to(self, callback: UploadErrorHandler) -> None:
        """Notify the upload caller of a failure while leaving cancellations silent."""
        if self.completion is None:
            return

        def notify(completion: Future[None]) -> None:
            if completion.cancelled():
                return
            error = completion.exception()
            if error is None or isinstance(error, UploadAbortedError):
                return
            try:
                callback(error)
            except Exception as callback_error:  # noqa: BLE001 - isolate consumer hooks
                logger.warning(
                    "Upload failure callback raised (%s)", type(callback_error).__name__
                )

        self.completion.add_done_callback(notify)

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
        self,
        fieldname: str,
        stream: AsyncIterable[bytes],
        info: FileInfo,
        on_error: UploadErrorHandler | None = None,
    ) -> UploadedFile: ...
    async def abort_upload(self, file: UploadedFile) -> None: ...
    async def delete_file(self, id: str) -> None: ...


@runtime_checkable
class ReadableUploadProvider(UploadProvider, Protocol):
    """An upload provider that can serve stored objects back to callers."""

    async def get_file(self, id: str) -> AsyncIterator[bytes] | None: ...


@runtime_checkable
class UploadLifecycleAware(Protocol):
    """An upload provider with application-scoped lifecycle checks."""

    def register_upload_lifecycle(self, lifecycle: ProcessLifecycle) -> bool:
        """Register lifecycle checks and report whether they own shutdown."""
        ...


class Uploads:
    """Resolve upload operations through the active application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds
        self.bonds.expect_bond(BOND_TYPE)

    def set_provider(self, provider: UploadProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> UploadProvider:
        try:
            return self.bonds.require(BOND_TYPE, as_type=UploadProvider)
        except LookupError as error:
            message = I18n(self.bonds).translate(
                "uploads.error.noProvider",
                default="Upload provider not configured. Call setProvider() first.",
            )
            raise LookupError(message) from error


@dataclass(frozen=True)
class ReceiveUploadsOptions:
    """Limits and accepted media for a route that receives multipart files."""

    field: str
    max_file_bytes: int = DEFAULT_MAX_FILE_BYTES
    max_files: int = 1
    types: tuple[str, ...] | None = None
    required: bool = True
    max_fields: int = DEFAULT_MAX_FIELDS
    max_field_bytes: int = DEFAULT_MAX_FIELD_BYTES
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


type UploadParser = Callable[[Request], Awaitable[list[UploadedFile]]]
type UploadParserFactory = Callable[
    [ReceiveUploadsOptions, UploadProvider], UploadParser
]


class UploadParsers:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_upload_parser_factory(self, factory: UploadParserFactory) -> None:
        self._bonds.bond(_UPLOAD_FACTORY, factory)

    def get_upload_parser_factory(self) -> UploadParserFactory | None:
        factory = self._bonds.get(_UPLOAD_FACTORY)
        if factory is not None:
            if not callable(factory):
                raise TypeError("The upload parser factory must be callable")
            return cast(UploadParserFactory, factory)
        provider = self._bonds.get("body-parser")
        if not isinstance(provider, UploadParserProvider):
            return None

        def bound(
            options: ReceiveUploadsOptions, storage: UploadProvider
        ) -> UploadParser:
            async def parse(request: Request) -> list[UploadedFile]:
                return await provider.receive(request, options, storage)

            return parse

        return bound


def create_upload_parser(
    options: ReceiveUploadsOptions, storage: UploadProvider | None = None
) -> UploadParser:
    async def receive(request: Request) -> list[UploadedFile]:
        bonds = request.app.state.bonds
        factory = UploadParsers(bonds).get_upload_parser_factory()
        if factory is None:
            raise LookupError("No upload parser factory has been bonded")
        destination = Uploads(bonds).get_provider() if storage is None else storage
        return await factory(options, destination)(request)

    return receive


def receive_uploads(
    options: ReceiveUploadsOptions,
) -> UploadParser:
    """Create a FastAPI dependency backed by the application's upload parser and storage."""
    return create_upload_parser(options)


def set_parsed_uploads(
    request: Request, fieldname: str, files: Sequence[UploadedFile]
) -> None:
    """Replace the files associated with one field in the request's parsed list."""
    if any(file.fieldname != fieldname for file in files):
        raise ValueError("Parsed uploads must match the selected field")
    current: list[UploadedFile] = getattr(request.state, "uploads", [])
    position = next(
        (index for index, file in enumerate(current) if file.fieldname == fieldname),
        len(current),
    )
    current[:] = [file for file in current if file.fieldname != fieldname]
    current[position:position] = files
    request.state.uploads = current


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
    subtype = media.split("/", 1)[-1]
    return (
        media in BLOCKED_UPLOAD_TYPES
        or subtype.endswith("+xml")
        or bool(re.search(r"javascript|ecmascript|jscript|livescript", subtype))
    )


def blocked_type_refusal(info: FileInfo) -> UploadRefusedError | None:
    """Return the standard error for an active content type refused by storage."""
    media = base_upload_type(info.mime_type)
    if info.allow_active_types is True or not is_blocked_upload_type(media):
        return None
    return UploadRefusedError(
        415,
        "uploads.error.fileTypeBlocked",
        f"Files of type {media} cannot be uploaded.",
        values={"type": media},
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
        name = filename.encode("utf-16-le", "surrogatepass")[
            : _MAX_FILENAME_UNITS * 2
        ].decode("utf-16-le", "replace")
        fallback = re.sub(
            r'[^\x20-\x7e]|["\\%]',
            lambda match: "__" if ord(match[0]) > 0xFFFF else "_",
            name,
        )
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
