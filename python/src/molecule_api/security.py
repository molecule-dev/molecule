"""Swappable password and session token contracts."""

import os
from collections.abc import Mapping
from typing import Protocol, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_number


class PasswordTooLong(ValueError):
    """The selected provider cannot store a password of that length."""


def web_utf8(value: str) -> bytes:
    """Encode text as Web Platform TextEncoder does, including lone surrogates."""
    try:
        return value.encode()
    except UnicodeEncodeError:
        return (
            value.encode("utf-16-le", "surrogatepass")
            .decode("utf-16-le", "replace")
            .encode()
        )


def password_rounds(*, require_integer: bool = False) -> int | float:
    value = parse_config_number(os.getenv("SALT_ROUNDS", "12"))
    if not value or (require_integer and not value.is_integer()):
        return 12
    clamped = max(10, min(value, 16))
    return int(clamped) if float(clamped).is_integer() else clamped


@runtime_checkable
class PasswordHashProvider(Protocol):
    """Provide the public password hash and compare operations."""

    async def hash(self, password: str, salt_rounds: float | None = None) -> str: ...
    async def compare(self, password: str, digest: str) -> bool: ...


class Passwords:
    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds

    def set_provider(self, provider: PasswordHashProvider) -> None:
        self._bonds.bond("password", provider)

    def get_provider(self) -> PasswordHashProvider:
        provider: object = self._bonds.require("password")
        if not isinstance(provider, PasswordHashProvider):
            raise TypeError("The password bond must implement hash and compare")
        return provider

    def has_provider(self) -> bool:
        return self._bonds.is_bonded("password")

    async def hash(self, password: str, salt_rounds: float | None = None) -> str:
        rounds = password_rounds() if salt_rounds is None else salt_rounds
        return await self.get_provider().hash(password, rounds)

    async def compare(self, password: str, digest: str) -> bool:
        return await self.get_provider().compare(password, digest)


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
