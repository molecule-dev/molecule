"""Stream encrypted upload objects while preserving legacy file IDs."""

import asyncio
import re
from base64 import b64decode, urlsafe_b64encode
from collections.abc import AsyncIterable, AsyncIterator, Callable
from contextlib import suppress
from dataclasses import dataclass, replace
from typing import Protocol, TypedDict, cast

from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry
from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.bonds.filesystem_uploads import FilesystemUploads
from molecule_api.encryption import (
    Encryption,
    StreamEncryptionProvider,
    has_stream_encryption,
)
from molecule_api.uploads import (
    FileInfo,
    ReadableUploadProvider,
    UploadAbortedError,
    UploadedFile,
    UploadErrorHandler,
    UploadProvider,
    blocked_type_refusal,
)

ENCRYPTED_ID_PREFIX = "enc1."
_BASE64_URL = re.compile(r"[A-Za-z0-9_-]+\Z")


class EncryptionUnavailableError(RuntimeError):
    pass


class EncryptionContextMismatchError(ValueError):
    pass


class InvalidEncryptionContextError(ValueError):
    pass


class EncryptedUploadContext(TypedDict):
    fieldname: str
    filename: str
    mimeType: str


class ConfigurableChunkEncryption(Protocol):
    def encrypt_stream(
        self, source: AsyncIterable[bytes], *, context: str, chunk_bytes: int
    ) -> AsyncIterator[bytes]: ...


@dataclass(frozen=True)
class ParsedEncryptedId:
    context: str
    inner_id: str


def _unicode_context(context: str) -> str:
    return context.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")


def encode_encrypted_id(context: str, inner_id: str) -> str:
    normalized = _unicode_context(context).encode()
    encoded = urlsafe_b64encode(normalized).decode("ascii").rstrip("=")
    return f"{ENCRYPTED_ID_PREFIX}{encoded}.{inner_id}"


def parse_encrypted_id(file_id: str) -> ParsedEncryptedId | None:
    if not isinstance(file_id, str) or not file_id.startswith(ENCRYPTED_ID_PREFIX):
        return None
    context, _, inner_id = file_id[len(ENCRYPTED_ID_PREFIX) :].partition(".")
    if not inner_id or not _BASE64_URL.fullmatch(context):
        return None
    # Node discards a dangling base64 sextet and replaces invalid UTF-8.
    if len(context) % 4 == 1:
        context = context[:-1]
    decoded = b64decode(
        context + "=" * (-len(context) % 4), altchars=b"-_"
    ).decode(errors="replace")
    return ParsedEncryptedId(decoded, inner_id)


@dataclass(frozen=True)
class _Upload:
    inner: UploadedFile
    task: asyncio.Task[None]


class EncryptedUploads:
    secret_definitions = AesEncryption.secret_definitions

    def __init__(
        self,
        inner: UploadProvider,
        *,
        encryption: StreamEncryptionProvider | None = None,
        bonds: BondRegistry | None = None,
        context: Callable[[EncryptedUploadContext], str] | None = None,
        chunk_bytes: int | None = None,
    ) -> None:
        self.inner = inner
        self._encryption = encryption
        self._bonds = bonds
        self._context = context
        self._chunk_bytes = chunk_bytes
        self._pending: dict[int, _Upload] = {}
        self._discarding: set[asyncio.Task[None]] = set()

    @classmethod
    def from_environment(cls) -> "EncryptedUploads":
        return cls(FilesystemUploads.from_environment(), encryption=AesEncryption())

    def _streams(self) -> StreamEncryptionProvider:
        provider: object = self._encryption
        if provider is None and self._bonds is not None:
            try:
                provider = Encryption(self._bonds).get_provider()
            except LookupError:
                pass
        if not has_stream_encryption(provider):
            raise EncryptionUnavailableError(
                "Bond an encryption provider that supports streams."
            )
        return provider

    def _failure(self, operation: str, error: Exception) -> None:
        if self._bonds is not None:
            Analytics(self._bonds).track_bond_failure(
                "uploads-encrypted", operation, error
            )

    def _start_encryption(
        self, fieldname: str, stream: AsyncIterable[bytes], info: FileInfo
    ) -> tuple[str, AsyncIterator[bytes]]:
        ciphertext = self._streams()
        context = (
            self._context(
                {
                    "fieldname": fieldname,
                    "filename": info.filename or "",
                    "mimeType": info.mime_type,
                }
            )
            if self._context is not None
            else fieldname
        )
        if not isinstance(context, str) or not context:
            raise InvalidEncryptionContextError(
                "The encryption context must be a non-empty string."
            )
        context = _unicode_context(context)
        if self._chunk_bytes is None:
            return context, ciphertext.encrypt_stream(stream, context=context)
        return context, cast(ConfigurableChunkEncryption, ciphertext).encrypt_stream(
            stream, context=context, chunk_bytes=self._chunk_bytes
        )

    def upload(
        self,
        fieldname: str,
        stream: AsyncIterable[bytes],
        info: FileInfo,
        on_error: UploadErrorHandler | None = None,
    ) -> UploadedFile:
        try:
            if refusal := blocked_type_refusal(info):
                raise refusal
            context, encrypted = self._start_encryption(fieldname, stream, info)
        except Exception as error:  # noqa: BLE001 - external provider setup can fail synchronously.
            self._failure("upload", error)
            if on_error is None:
                raise
            async def discard() -> None:
                with suppress(Exception):
                    async for _ in stream:
                        pass

            task = asyncio.create_task(discard())
            self._discarding.add(task)
            task.add_done_callback(self._discarding.discard)
            rejection = asyncio.get_running_loop().create_future()
            rejection.set_exception(error)
            rejection.exception()
            on_error(error)
            return UploadedFile(
                "",
                fieldname,
                info.filename or "",
                info.encoding,
                info.mime_type,
                completion=rejection,
            )

        stream_error: Exception | None = None

        async def observe() -> AsyncIterator[bytes]:
            nonlocal stream_error
            try:
                async for chunk in encrypted:
                    yield chunk
            except Exception as error:  # noqa: BLE001 - record stream failures without changing their type.
                stream_error = error
                self._failure("encrypt", error)
                raise
            finally:
                if callable(close := getattr(encrypted, "aclose", None)):
                    await close()

        inner = self.inner.upload(fieldname, observe(), info)
        loop = asyncio.get_running_loop()
        completion: asyncio.Future[None] = loop.create_future()
        file = UploadedFile(
            encode_encrypted_id(context, inner.id) if inner.id else "",
            fieldname,
            info.filename or "",
            info.encoding,
            info.mime_type,
            completion=completion,
        )

        if on_error is not None:
            file.report_failure_to(on_error)
        else:
            completion.add_done_callback(
                lambda done: done.exception() if not done.cancelled() else None
            )

        async def wait() -> None:
            try:
                await inner.wait()
                if stream_error is not None:
                    raise stream_error
            except asyncio.CancelledError:
                if not completion.done():
                    completion.set_exception(UploadAbortedError())
                raise
            except Exception as error:  # noqa: BLE001 - preserve the error that reached the upload handle.
                if stream_error is not None:
                    with suppress(Exception):
                        await self.inner.abort_upload(inner)
                if not completion.done():
                    completion.set_exception(
                        stream_error if stream_error is not None else error
                    )
            else:
                file.id = encode_encrypted_id(context, inner.id) if inner.id else ""
                file.size, file.location, file.uploaded = (
                    inner.size,
                    inner.location,
                    inner.uploaded,
                )
                if not completion.done():
                    completion.set_result(None)

        task = loop.create_task(wait())
        reference = id(file)
        self._pending[reference] = _Upload(inner, task)
        task.add_done_callback(lambda _: self._pending.pop(reference, None))
        return file

    async def abort_upload(self, file: UploadedFile) -> None:
        if state := self._pending.get(id(file)):
            try:
                await self.inner.abort_upload(state.inner)
            finally:
                state.task.cancel()
                with suppress(asyncio.CancelledError):
                    await state.task
                if file.completion is not None and not file.completion.done():
                    file.completion.set_exception(UploadAbortedError())
            return
        parsed = parse_encrypted_id(file.id)
        await self.inner.abort_upload(
            replace(file, id=parsed.inner_id) if parsed else file
        )

    async def get_file(
        self, id: str, *, expect_context: str | None = None
    ) -> AsyncIterator[bytes] | None:
        if not isinstance(self.inner, ReadableUploadProvider):
            raise TypeError("The inner upload provider does not implement get_file.")
        parsed = parse_encrypted_id(id)
        if parsed is None:
            return await self.inner.get_file(id)
        if expect_context is not None and expect_context != parsed.context:
            raise EncryptionContextMismatchError(
                "The file ID carries a different encryption context."
            )
        ciphertext = self._streams()
        source = await self.inner.get_file(parsed.inner_id)
        if source is None:
            return None

        async def decrypt() -> AsyncIterator[bytes]:
            try:
                async for chunk in ciphertext.decrypt_stream(
                    source, context=parsed.context
                ):
                    yield chunk
            except Exception as error:  # noqa: BLE001 - stream errors remain visible to the reader.
                self._failure("decrypt", error)
                raise
            finally:
                if callable(close := getattr(source, "aclose", None)):
                    await close()

        return decrypt()

    async def delete_file(self, id: str) -> None:
        parsed = parse_encrypted_id(id)
        await self.inner.delete_file(parsed.inner_id if parsed else id)

    parse_id = staticmethod(parse_encrypted_id)

    @staticmethod
    def is_encrypted_id(file_id: str) -> bool:
        return parse_encrypted_id(file_id) is not None
