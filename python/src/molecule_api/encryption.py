"""Application-scoped encryption providers and the portable stream contract."""

from collections.abc import AsyncIterable, AsyncIterator
from typing import Literal, Protocol, TypeGuard, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "encryption"
ENCRYPTED_STREAM_FORMAT = "mol-aead-chunked-v2"
type EncryptionStreamErrorCode = Literal[
    "bad-header",
    "unknown-key-version",
    "unknown-key",
    "auth",
    "truncated",
    "overflow",
    "internal",
]
_STREAM_ERROR_CODES = {
    "bad-header",
    "unknown-key-version",
    "unknown-key",
    "auth",
    "truncated",
    "overflow",
    "internal",
}


class EncryptionStreamError(ValueError):
    name = "EncryptionStreamError"

    def __init__(self, code: EncryptionStreamErrorCode, message: str) -> None:
        super().__init__(message)
        self.code = code


def is_encryption_stream_error(error: object) -> TypeGuard[EncryptionStreamError]:
    return (
        isinstance(error, BaseException)
        and getattr(error, "name", type(error).__name__) == "EncryptionStreamError"
        and isinstance(code := getattr(error, "code", None), str)
        and code in _STREAM_ERROR_CODES
    )


@runtime_checkable
class EncryptionProvider(Protocol):
    async def encrypt(self, plaintext: str, context: str | None = None) -> str: ...
    async def decrypt(self, ciphertext: str, context: str | None = None) -> str: ...
    async def hash(self, data: str) -> str: ...
    async def verify(self, data: str, hashed: str) -> bool: ...
    async def rotate_key(self, old_key: str, new_key: str) -> None: ...


@runtime_checkable
class StreamEncryptionProvider(Protocol):
    def encrypt_stream(
        self, source: AsyncIterable[bytes], *, context: str | None = None
    ) -> AsyncIterator[bytes]: ...
    def decrypt_stream(
        self, source: AsyncIterable[bytes], *, context: str | None = None
    ) -> AsyncIterator[bytes]: ...


def has_stream_encryption(provider: object) -> TypeGuard[StreamEncryptionProvider]:
    return isinstance(provider, StreamEncryptionProvider)


class Encryption:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: EncryptionProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> EncryptionProvider:
        return self.bonds.require(BOND_TYPE, as_type=EncryptionProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def encrypt(self, plaintext: str, context: str | None = None) -> str:
        return await self.get_provider().encrypt(plaintext, context)

    async def decrypt(self, ciphertext: str, context: str | None = None) -> str:
        return await self.get_provider().decrypt(ciphertext, context)

    async def hash(self, data: str) -> str:
        return await self.get_provider().hash(data)

    async def verify(self, data: str, hashed: str) -> bool:
        return await self.get_provider().verify(data, hashed)

    async def rotate_key(self, old_key: str, new_key: str) -> None:
        await self.get_provider().rotate_key(old_key, new_key)
