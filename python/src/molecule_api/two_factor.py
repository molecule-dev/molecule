"""One-time password enrollment and verification contract."""

from dataclasses import dataclass
from typing import Literal, Protocol, runtime_checkable

from molecule_api.bond import BondRegistry

_BOND_TYPE = "two-factor"


@dataclass(frozen=True)
class TwoFactorResult:
    """Report verification and the counter to consume on success."""

    valid: bool
    time_step: int | None = None
    reason: Literal["replay", "format"] | None = None


@runtime_checkable
class TwoFactorProvider(Protocol):
    """Generate and validate TOTP credentials without coupling callers to the library."""

    def generate_secret(self) -> str: ...
    async def get_urls(
        self, username: str, service: str, secret: str
    ) -> dict[str, str]: ...
    async def verify(
        self,
        secret: str,
        token: str,
        *,
        after_time_step: int | None = None,
        epoch_tolerance: tuple[int, int] = (60, 30),
    ) -> TwoFactorResult: ...


class TwoFactor:
    """Delegate enrollment and verification to the application's bonded provider."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds
        self._bonds.expect_bond(_BOND_TYPE)

    def set_provider(self, provider: TwoFactorProvider) -> None:
        self._bonds.bond(_BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND_TYPE)

    def get_provider(self) -> TwoFactorProvider:
        return self._bonds.require(_BOND_TYPE, as_type=TwoFactorProvider)

    def generate_secret(self) -> str:
        return self.get_provider().generate_secret()

    async def get_urls(
        self, username: str, service: str, secret: str
    ) -> dict[str, str]:
        return await self.get_provider().get_urls(username, service, secret)

    async def verify(
        self,
        secret: str,
        token: str,
        *,
        after_time_step: int | None = None,
        epoch_tolerance: tuple[int, int] = (60, 30),
    ) -> TwoFactorResult:
        return await self.get_provider().verify(
            secret,
            token,
            after_time_step=after_time_step,
            epoch_tolerance=epoch_tolerance,
        )
