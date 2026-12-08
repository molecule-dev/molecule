"""AES field encryption compatible with Molecule's Web Crypto bond."""

import re
from collections.abc import Sequence
from hashlib import sha256
from typing import TypedDict

from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.security import web_utf8


class PriorAesKey(TypedDict):
    version: int
    key: str


class WebCryptoAes(AesEncryption):
    """Use the Web Crypto provider's versioned AES-256-GCM field format."""

    def __init__(
        self,
        key: str | None = None,
        *,
        algorithm: str = "aes-256-gcm",
        key_version: int = 1,
        prior_keys: Sequence[PriorAesKey] = (),
    ) -> None:
        if algorithm != "aes-256-gcm":
            raise ValueError("The Web Crypto encryption bond supports AES-256-GCM.")
        revisions = {item["version"]: item["key"] for item in prior_keys}
        if len(revisions) != len(prior_keys):
            raise ValueError("Duplicate AES key version.")
        super().__init__(key, key_version=key_version, prior_keys=revisions)

    async def encrypt(self, plaintext: str, context: str | None = None) -> str:
        return await super().encrypt(
            web_utf8(plaintext).decode(),
            web_utf8(context).decode() if context else None,
        )

    async def decrypt(self, ciphertext: str, context: str | None = None) -> str:
        if ciphertext != ciphertext.lower():
            raise ValueError("Invalid AES ciphertext format.")
        plaintext = await super().decrypt(
            ciphertext, web_utf8(context).decode() if context else None
        )
        return plaintext.removeprefix("\ufeff")

    async def hash(self, data: str) -> str:
        return sha256(web_utf8(data)).hexdigest()

    async def verify(self, data: str, hashed: str) -> bool:
        return bool(re.fullmatch(r"[0-9a-f]{64}", hashed)) and await super().verify(
            data, hashed
        )
