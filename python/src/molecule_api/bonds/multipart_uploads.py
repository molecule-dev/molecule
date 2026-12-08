"""Bounded route-level multipart parsing and rejected-upload cleanup."""

import asyncio
from collections.abc import AsyncGenerator, AsyncIterator
from fnmatch import fnmatchcase

from fastapi import Request
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.requests import ClientDisconnect
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from molecule_api.http import ApiError
from molecule_api.uploads import (
    FileInfo,
    ReceiveUploadsOptions,
    UploadedFile,
    UploadProvider,
    base_upload_type,
    blocked_type_refusal,
    discard_uploads,
)


def _failure(status: int, code: str, message: str) -> ApiError:
    return ApiError(status, f"uploads.error.{code}", message)


class _LimitedMultipartParser(MultiPartParser):
    def __init__(self, request: Request, options: ReceiveUploadsOptions) -> None:
        self.options = options
        self.file_bytes = 0
        self.finished = False
        super().__init__(
            request.headers,
            self._bounded_stream(request),
            max_files=options.max_files,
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
                raise _failure(413, "fileTooLarge", "The upload is too large.")
            yield chunk
        if not self.finished:
            raise _failure(400, "badRequest", "The upload did not finish.")

    def on_end(self) -> None:
        self.finished = True

    def on_part_begin(self) -> None:
        self.file_bytes = 0
        super().on_part_begin()

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        if self._current_part.file is not None:
            self.file_bytes += end - start
            if self.file_bytes > self.options.max_file_bytes:
                raise _failure(413, "fileTooLarge", "The uploaded file is too large.")
        super().on_part_data(data, start, end)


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
        raise _failure(415, "expectedMultipart", "Expected a multipart form upload.")
    try:
        form = await _LimitedMultipartParser(request, options).parse()
    except MultiPartException as error:
        if error.message.startswith(("Too many", "Part exceeded")):
            raise _failure(
                413, "fileTooLarge", "The upload exceeds the route's limits."
            ) from None
        raise _failure(400, "badRequest", "Invalid multipart form.") from None
    except ClientDisconnect:
        raise _failure(400, "badRequest", "The upload did not finish.") from None
    fields = {}
    files: list[UploadedFile] = []
    request.state.uploads = files
    request.state.upload_storage = storage
    try:
        for field, part in form.multi_items():
            if not isinstance(part, UploadFile):
                fields[field] = part
                continue
            if field != options.field:
                raise _failure(400, "unexpectedField", "Unexpected file field.")
            mime_type = part.content_type or "application/octet-stream"
            if options.types is not None and not any(
                fnmatchcase(base_upload_type(mime_type), pattern.lower())
                for pattern in options.types
            ):
                raise _failure(
                    415, "fileTypeNotAllowed", "This file type is not accepted."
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
            raise _failure(400, "fileRequired", "An upload file is required.")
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
