"""Bounded route-level multipart parsing and rejected-upload cleanup."""

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator, Mapping

from fastapi import Request
from python_multipart.exceptions import MultipartParseError
from starlette.datastructures import FormData, UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.bond import BondRegistry
from molecule_api.http import ApiError
from molecule_api.i18n import I18n
from molecule_api.uploads import (
    FileInfo,
    ReceiveUploadsOptions,
    UploadedFile,
    UploadProvider,
    base_upload_type,
    blocked_type_refusal,
    discard_uploads,
)


def _failure(
    request: Request,
    status: int,
    code: str,
    message: str,
    values: Mapping[str, str | int] | None = None,
) -> ApiError:
    key = f"middleware.error.{code}"
    app = request.scope.get("app")
    bonds = getattr(getattr(app, "state", None), "bonds", None)
    if isinstance(bonds, BondRegistry):
        message = I18n(bonds).translate(key, values, default=message)
    return ApiError(status, key, message)


def format_byte_limit(count: int) -> str:
    for unit, divisor in (("MB", 1024 * 1024), ("KB", 1024)):
        if count >= divisor:
            whole, tenths = divmod((count * 10 + divisor // 2) // divisor, 10)
            return f"{whole}.{tenths} {unit}" if tenths else f"{whole} {unit}"
    return f"{count} B"


def accepts_type(allowed: tuple[str, ...] | None, mime_type: str) -> bool:
    declared = base_upload_type(mime_type)
    return not allowed or any(
        (
            declared.startswith(pattern[:-1])
            if pattern.endswith("/*")
            else declared == pattern
        )
        for pattern in (entry.strip().lower() for entry in allowed)
    )


def _unexpected_file(request: Request, field: str, expected: str) -> ApiError:
    return _failure(
        request,
        400,
        "unexpectedFile",
        f'Send the file in the "{expected}" field, not "{field}".',
        {"field": field, "expected": expected},
    )


def _too_many_files(request: Request, limit: int) -> ApiError:
    return _failure(
        request,
        413,
        "tooManyFiles",
        f"Too many files. The limit is {limit}.",
        {"max": limit},
    )


class _LimitedMultipartParser(MultiPartParser):
    def __init__(self, request: Request, options: ReceiveUploadsOptions) -> None:
        self.options = options
        self.request = request
        self.file_bytes = 0
        self.finished = False
        super().__init__(
            request.headers,
            self._bounded_stream(request),
            max_files=options.max_files + 1,
            max_fields=options.max_fields,
            max_part_size=options.max_field_bytes,
        )

    async def _bounded_stream(self, request: Request) -> AsyncGenerator[bytes, None]:
        # Bound aggregate buffering, including multipart headers and separators.
        total = 0
        maximum = (
            self.options.max_file_bytes * self.options.max_files
            + self.options.max_field_bytes * self.options.max_fields
            + 65536
        )
        for_chunk = request.stream()
        async for chunk in for_chunk:
            total += len(chunk)
            if total > maximum:
                raise _failure(
                    request, 413, "payloadTooLarge", "The request is too large."
                )
            yield chunk
        if not self.finished:
            raise _failure(request, 400, "badRequest", "Bad request.")

    def on_end(self) -> None:
        self.finished = True

    def on_part_begin(self) -> None:
        self.file_bytes = 0
        super().on_part_begin()

    def on_headers_finished(self) -> None:
        super().on_headers_finished()
        if self._current_part.file is not None:
            field = self._current_part.field_name
            if field != self.options.field:
                raise _unexpected_file(self.request, field, self.options.field)
            if self._current_files > self.options.max_files:
                raise _too_many_files(self.request, self.options.max_files)

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        if self._current_part.file is not None:
            self.file_bytes += end - start
            if self.file_bytes > self.options.max_file_bytes:
                limit = format_byte_limit(self.options.max_file_bytes)
                raise _failure(
                    self.request,
                    413,
                    "fileTooLarge",
                    f"The file is larger than {limit}.",
                    {"limit": limit},
                )
        super().on_part_data(data, start, end)

    async def parse(self) -> FormData:
        try:
            return await super().parse()
        except (ApiError, ClientDisconnect, MultipartParseError):
            for file in self._files_to_close_on_error:
                file.close()
            raise


async def _chunks(file: UploadFile) -> AsyncIterator[bytes]:
    while chunk := await file.read(64 * 1024):
        yield chunk


async def receive_multipart(
    request: Request, options: ReceiveUploadsOptions, storage: UploadProvider
) -> list[UploadedFile]:
    """Store the validated files before the route handler receives the body."""
    if (
        base_upload_type(request.headers.get("content-type", ""))
        != "multipart/form-data"
    ):
        raise _failure(
            request,
            415,
            "notMultipart",
            f'Send the file as multipart/form-data in the "{options.field}" field.',
            {"field": options.field},
        )
    try:
        form = await _LimitedMultipartParser(request, options).parse()
    except MultiPartException as error:
        if error.message.startswith("Too many files"):
            raise _too_many_files(request, options.max_files) from None
        if error.message.startswith(("Too many", "Part exceeded")):
            raise _failure(
                request, 413, "payloadTooLarge", "The request is too large."
            ) from None
        raise _failure(request, 400, "badRequest", "Bad request.") from None
    except (ClientDisconnect, MultipartParseError):
        raise _failure(request, 400, "badRequest", "Bad request.") from None
    fields = {}
    files: list[UploadedFile] = []
    request.state.uploads = files
    request.state.upload_storage = storage
    try:
        for field, part in form.multi_items():
            if not isinstance(part, UploadFile):
                fields[field] = part
                continue
            mime_type = part.content_type or "application/octet-stream"
            if not accepts_type(options.types, mime_type):
                allowed = ", ".join(options.types or ())
                raise _failure(
                    request,
                    415,
                    "fileTypeNotAllowed",
                    f"This file type is not allowed. Allowed types: {allowed}.",
                    {"types": allowed},
                )
            metadata = FileInfo(
                part.filename,
                part.headers.get("content-transfer-encoding", "7bit"),
                mime_type,
                options.allow_active_types,
            )
            if refusal := blocked_type_refusal(metadata):
                raise refusal
            file = storage.upload(field, _chunks(part), metadata)
            files.append(file)
            await file.wait()
        if not files and options.required:
            raise _failure(
                request,
                400,
                "fileMissing",
                f'Send a file in the "{options.field}" field.',
                {"field": options.field},
            )
        request.state.body = fields
        return files
    except BaseException:
        await asyncio.shield(discard_uploads(request))
        raise
    finally:
        await form.close()


class UploadLifecycleMiddleware:
    """Discard route-owned files when the route returns an error response."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_cleanup(message: Message) -> None:
            if (
                message["type"] == "http.response.start"
                and message["status"] >= 400
                and scope.get("state", {}).get("uploads")
            ):
                await discard_uploads(Request(scope))
            await send(message)

        await self.app(scope, receive, send_with_cleanup)
