"""One-time password enrollment and verification contract."""

from dataclasses import dataclass
from typing import Literal, Protocol, runtime_checkable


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
