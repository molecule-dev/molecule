"""Stream encrypted upload objects while preserving legacy file IDs."""

import asyncio
import re
from base64 import b64decode, urlsafe_b64encode
from binascii import Error as Base64Error
from collections.abc import AsyncIterable, AsyncIterator, Callable
from contextlib import suppress
from dataclasses import dataclass, replace
from typing import Protocol, TypedDict, cast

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


def encode_encrypted_id(context: str, inner_id: str) -> str:
    encoded = urlsafe_b64encode(context.encode()).decode("ascii").rstrip("=")
    return f"{ENCRYPTED_ID_PREFIX}{encoded}.{inner_id}"


def parse_encrypted_id(file_id: str) -> ParsedEncryptedId | None:
    if not isinstance(file_id, str) or not file_id.startswith(ENCRYPTED_ID_PREFIX):
        return None
    context, _, inner_id = file_id[len(ENCRYPTED_ID_PREFIX) :].partition(".")
    if not inner_id or not _BASE64_URL.fullmatch(context):
        return None
    try:
        decoded = b64decode(
            context + "=" * (-len(context) % 4), altchars=b"-_", validate=True
        ).decode()
    except (Base64Error, UnicodeDecodeError):
        return None
    return ParsedEncryptedId(decoded, inner_id) if decoded else None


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

    def upload(
        self,
        fieldname: str,
        stream: AsyncIterable[bytes],
        info: FileInfo,
        on_error: UploadErrorHandler | None = None,
    ) -> UploadedFile:
        if refusal := blocked_type_refusal(info):
            if on_error is None:
                raise refusal
            on_error(refusal)
            return UploadedFile(
                "", fieldname, info.filename or "", info.encoding, info.mime_type
            )
        ciphertext = self._streams()
        context = (
            self._context(
                {
                    "fieldname": fieldname,
                    "filename": info.filename or "",
                    "mimeType": info.mime_type,
                }
            )
            if self._context
            else fieldname
        )
        if not isinstance(context, str) or not context:
            raise InvalidEncryptionContextError(
                "The encryption context must be a non-empty string."
            )
        if self._chunk_bytes is None:
            encrypted = ciphertext.encrypt_stream(stream, context=context)
        else:
            encrypted = cast(ConfigurableChunkEncryption, ciphertext).encrypt_stream(
                stream, context=context, chunk_bytes=self._chunk_bytes
            )
        inner = self.inner.upload(fieldname, encrypted, info)
        loop = asyncio.get_running_loop()
        completion: asyncio.Future[None] = loop.create_future()
        file = UploadedFile(
            encode_encrypted_id(context, inner.id) if inner.id else "",
            fieldname,
            inner.filename,
            inner.encoding,
            inner.mimetype,
            completion=completion,
        )

        if on_error is not None:
            file.report_failure_to(on_error)

        async def wait() -> None:
            try:
                await inner.wait()
            except asyncio.CancelledError:
                if not completion.done():
                    completion.set_exception(UploadAbortedError())
                raise
            except Exception as error:  # noqa: BLE001 - preserve the error that reached the upload handle.
                if not completion.done():
                    completion.set_exception(error)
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
