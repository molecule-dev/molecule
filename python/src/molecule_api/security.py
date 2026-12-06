"""Swappable password and session token contracts."""

from collections.abc import Mapping
from typing import Protocol, runtime_checkable


@runtime_checkable
class PasswordProvider(Protocol):
    """Hash passwords and validate stored password credentials."""

    async def hash(self, password: str) -> str: ...
    async def verify(self, password: str, digest: str | None) -> bool: ...


@runtime_checkable
class TokenProvider(Protocol):
    """Sign and verify a device-bound Molecule session."""

    def sign(self, claims: Mapping[str, str], lifetime: int) -> str: ...
    def verify(self, token: str) -> Mapping[str, object] | None: ...
