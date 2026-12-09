"""AES-256-GCM field encryption with a versioned keyring and streaming support."""

import hmac
import os
import re
import secrets
from collections.abc import AsyncIterable, AsyncIterator, Mapping, Sequence
from hashlib import sha256
from threading import Lock

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from molecule_api.bonds.aes_stream import (
    DEFAULT_STREAM_CHUNK_BYTES,
    MAX_KEY_VERSION,
    missing_key_message,
    open_stream,
    seal_stream,
)
from molecule_api.secrets import SecretDefinition

_KEY = re.compile(r"[0-9a-fA-F]{64}")
_CIPHERTEXT = re.compile(
    r"v([0-9]{1,5}):([0-9a-fA-F]{24}):([0-9a-fA-F]{32}):([0-9a-fA-F]*)"
)


def _decode_key(value: str, label: str) -> bytes:
    if not _KEY.fullmatch(value):
        raise ValueError(
            f"Invalid AES {label}. Provide exactly 64 hexadecimal characters."
        )
    return bytes.fromhex(value)


def _validate_version(version: int) -> None:
    if type(version) is not int or not 0 <= version <= MAX_KEY_VERSION:
        raise ValueError("An AES key version must be an integer from 0 to 65535.")


class AesEncryption:
    secret_definitions = (
        SecretDefinition(
            "ENCRYPTION_KEY", "AES-256-GCM key encoded as 64 hexadecimal characters."
        ),
    )

    def __init__(
        self,
        key: str | None = None,
        *,
        key_version: int = 1,
        prior_keys: Mapping[int, str] | None = None,
        stream_chunk_bytes: int = DEFAULT_STREAM_CHUNK_BYTES,
    ) -> None:
        _validate_version(key_version)
        self._version = key_version
        self._keys: dict[int, bytes] = {}
        self._lock = Lock()
        self._stream_chunk_bytes = stream_chunk_bytes
        for version, stored_key in (prior_keys or {}).items():
            _validate_version(version)
            if version == key_version:
                raise ValueError(
                    "Prior key versions must differ from the current version."
                )
            self._keys[version] = _decode_key(stored_key, "prior key")
        if key is not None:
            self._keys[key_version] = _decode_key(key, "key")

    def _ensure_key(self) -> None:
        if self._version in self._keys:
            return
        value = os.environ.get("ENCRYPTION_KEY")
        if not value:
            raise RuntimeError("ENCRYPTION_KEY is required for AES encryption.")
        self._keys[self._version] = _decode_key(value, "ENCRYPTION_KEY")

    def _current(self) -> tuple[int, bytes]:
        with self._lock:
            self._ensure_key()
            return self._version, self._keys[self._version]

    def _resolve(self, version: int) -> bytes | None:
        with self._lock:
            self._ensure_key()
            return self._keys.get(version)

    async def encrypt(self, plaintext: str, context: str | None = None) -> str:
        version, key = self._current()
        iv = secrets.token_bytes(12)
        encrypted = AESGCM(key).encrypt(
            iv, plaintext.encode("utf-8"), (context or "").encode("utf-8")
        )
        return f"v{version}:{iv.hex()}:{encrypted[-16:].hex()}:{encrypted[:-16].hex()}"

    async def decrypt(self, ciphertext: str, context: str | None = None) -> str:
        match = _CIPHERTEXT.fullmatch(ciphertext)
        if match is None or len(match[4]) % 2:
            raise ValueError("Invalid AES ciphertext format.")
        version = int(match[1])
        if (key := self._resolve(version)) is None:
            raise ValueError(missing_key_message(version))
        try:
            plaintext = AESGCM(key).decrypt(
                bytes.fromhex(match[2]),
                bytes.fromhex(match[4] + match[3]),
                (context or "").encode("utf-8"),
            )
        except InvalidTag:
            raise ValueError("AES ciphertext failed authentication.") from None
        return plaintext.decode("utf-8", errors="replace")

    async def hash(self, data: str) -> str:
        self._current()
        return sha256(data.encode("utf-8")).hexdigest()

    async def verify(self, data: str, hashed: str) -> bool:
        computed = await self.hash(data)
        return hmac.compare_digest(computed.encode("ascii"), hashed.encode("utf-8"))

    async def rotate_key(self, old_key: str, new_key: str) -> None:
        replacement = _decode_key(new_key, "new key")
        with self._lock:
            self._ensure_key()
            if not _KEY.fullmatch(old_key) or not hmac.compare_digest(
                bytes.fromhex(old_key), self._keys[self._version]
            ):
                raise ValueError("Old key does not match the current encryption key.")
            version = max(self._keys) + 1
            if version > MAX_KEY_VERSION:
                raise ValueError(
                    "No AES key version remains. Prune retired key versions before rotating."
                )
            self._keys[version] = replacement
            self._version = version

    def prune_key_versions(self, keep: Sequence[int] = ()) -> list[int]:
        with self._lock:
            self._ensure_key()
            retained = {*keep, self._version}
            removed = [item for item in self._keys if item not in retained]
            for item in removed:
                del self._keys[item]
            return removed

    def encrypt_stream(
        self,
        source: AsyncIterable[bytes],
        *,
        context: str | None = None,
        chunk_bytes: int | None = None,
    ) -> AsyncIterator[bytes]:
        version, key = self._current()
        return seal_stream(
            source,
            key,
            version,
            self._stream_chunk_bytes if chunk_bytes is None else chunk_bytes,
            context,
        )

    def decrypt_stream(
        self, source: AsyncIterable[bytes], *, context: str | None = None
    ) -> AsyncIterator[bytes]:
        return open_stream(source, self._resolve, context)
