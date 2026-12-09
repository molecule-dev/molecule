"""Stream AES-256-GCM using Molecule's authenticated chunk framing."""

import hmac
import secrets
from collections.abc import AsyncIterable, AsyncIterator, Callable
from struct import Struct

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from molecule_api.encryption import ENCRYPTED_STREAM_FORMAT, EncryptionStreamError

DEFAULT_STREAM_CHUNK_BYTES = 1024 * 1024
MIN_STREAM_CHUNK_BYTES = 4 * 1024
MAX_STREAM_CHUNK_BYTES = 16 * 1024 * 1024
MAX_KEY_VERSION = 0xFFFF
STREAM_MAGIC = b"MOLAEAD2"
_HEADER = Struct(">8sHI32s8s")
_UINT32 = Struct(">I")
_TAG_BYTES = 16
_MAX_COUNTER = 0xFFFFFFFF
_INFO = ENCRYPTED_STREAM_FORMAT.encode("ascii")
_KEY_ID_LABEL = _INFO + b"/kid"


def missing_key_message(version: int) -> str:
    return f"No encryption key available for key version {version}. Seed it as a prior key before decrypting."


def _key_id(key: bytes) -> bytes:
    return hmac.digest(key, _KEY_ID_LABEL, "sha256")[:8]


def _material(key: bytes, salt: bytes) -> tuple[AESGCM, bytes]:
    derived = HKDF(algorithm=hashes.SHA256(), length=40, salt=salt, info=_INFO).derive(
        key
    )
    return AESGCM(derived[:32]), derived[32:]


def _valid_size(size: int) -> bool:
    return (
        type(size) is int and MIN_STREAM_CHUNK_BYTES <= size <= MAX_STREAM_CHUNK_BYTES
    )


def _counter_bytes(counter: int) -> bytes:
    if counter > _MAX_COUNTER:
        raise EncryptionStreamError(
            "overflow", "The encrypted stream exceeds 2^32 chunks."
        )
    return _UINT32.pack(counter)


class _Reader:
    def __init__(self, source: AsyncIterable[bytes]) -> None:
        self._source = aiter(source)
        self._tail = memoryview(b"")

    async def read(self, length: int) -> bytes:
        buffer = bytearray()
        while len(buffer) < length:
            if not self._tail:
                try:
                    self._tail = memoryview(await anext(self._source))
                except StopAsyncIteration:
                    break
            take = min(length - len(buffer), len(self._tail))
            buffer.extend(self._tail[:take])
            self._tail = self._tail[take:]
        return bytes(buffer)


async def seal_stream(
    source: AsyncIterable[bytes],
    key: bytes,
    version: int,
    chunk_bytes: int,
    context: str | None,
) -> AsyncIterator[bytes]:
    if not _valid_size(chunk_bytes):
        raise EncryptionStreamError(
            "internal",
            "Stream chunk size must be an integer from 4096 to 16777216 bytes.",
        )
    salt = secrets.token_bytes(32)
    header = _HEADER.pack(STREAM_MAGIC, version, chunk_bytes, salt, _key_id(key))
    cipher, prefix = _material(key, salt)
    aad = header + (context or "").encode("utf-8")
    reader = _Reader(source)
    yield header
    counter = 0
    while True:
        record = await reader.read(chunk_bytes)
        final = len(record) < chunk_bytes
        index = _counter_bytes(counter)
        yield cipher.encrypt(prefix + index, record, aad + index + bytes([final]))
        if final:
            return
        counter += 1


async def open_stream(
    source: AsyncIterable[bytes],
    resolve_key: Callable[[int], bytes | None],
    context: str | None,
) -> AsyncIterator[bytes]:
    reader = _Reader(source)
    header = await reader.read(_HEADER.size)
    if len(header) < _HEADER.size:
        raise EncryptionStreamError(
            "bad-header", "The encrypted stream header is incomplete."
        )
    magic, version, size, salt, key_id = _HEADER.unpack(header)
    if magic != STREAM_MAGIC or not _valid_size(size):
        raise EncryptionStreamError(
            "bad-header", "The encrypted stream header is invalid."
        )
    key = resolve_key(version)
    if key is None:
        raise EncryptionStreamError("unknown-key-version", missing_key_message(version))
    if not hmac.compare_digest(_key_id(key), key_id):
        raise EncryptionStreamError(
            "unknown-key",
            "The stream was written with a different key for this version.",
        )
    cipher, prefix = _material(key, salt)
    aad = header + (context or "").encode("utf-8")
    record_bytes = size + _TAG_BYTES
    counter = 0
    while True:
        record = await reader.read(record_bytes)
        if len(record) < _TAG_BYTES:
            raise EncryptionStreamError(
                "truncated",
                "The encrypted stream ended without its authenticated final chunk.",
            )
        final = len(record) < record_bytes
        index = _counter_bytes(counter)
        try:
            plaintext = cipher.decrypt(
                prefix + index, record, aad + index + bytes([final])
            )
        except InvalidTag:
            raise EncryptionStreamError(
                "auth", f"Encrypted stream chunk {counter} failed authentication."
            ) from None
        if plaintext:
            yield plaintext
        if final:
            return
        counter += 1
