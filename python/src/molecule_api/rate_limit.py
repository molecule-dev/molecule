"""Rate-limit options, normalized results and provider contracts."""

import math
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Protocol, runtime_checkable

from starlette.types import ASGIApp

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n

_SAFE_INTEGER = 2**53 - 1
_BOND_TYPE = "rate-limit"
_MAX_RESET = datetime.max.replace(tzinfo=UTC)


@dataclass(frozen=True)
class RateLimitOptions:
    """Window duration, request budget, and key prefix."""

    window_ms: int = 60_000
    maximum: int = 100
    key_prefix: str = "rl:"
    skip_failed_requests: bool = False
    skip_successful_requests: bool = False

    def __post_init__(self) -> None:
        if type(self.window_ms) is not int or not 1 <= self.window_ms <= _SAFE_INTEGER:
            raise ValueError("Rate limit window_ms must be a positive safe integer")
        if type(self.maximum) is not int or not 0 <= self.maximum <= _SAFE_INTEGER:
            raise ValueError("Rate limit maximum must be a nonnegative safe integer")


@dataclass(frozen=True)
class RateLimitResult:
    """Admission outcome, remaining budget, and retry time."""

    allowed: bool
    remaining: int
    total: int
    reset_at: datetime
    retry_after: int | None = None
    _reset_ms: int | None = field(default=None, repr=False, compare=False)

    @property
    def reset_epoch_seconds(self) -> int:
        """Expose the exact reset header even beyond Python's datetime range."""
        if self._reset_ms is not None:
            return -(-self._reset_ms // 1000)
        return math.ceil(self.reset_at.timestamp())


@runtime_checkable
class RateLimitProvider(Protocol):
    """Operations used by app services and HTTP middleware to limit requests."""

    async def check(self, key: str) -> RateLimitResult: ...
    async def consume(
        self,
        key: str,
        cost: int = 1,
        *,
        window_ms: int | None = None,
        maximum: int | None = None,
    ) -> RateLimitResult: ...
    async def refund(self, key: str, cost: int = 1) -> None: ...
    async def reset(self, key: str) -> None: ...
    async def get_remaining(self, key: str) -> int: ...
    def configure(self, options: RateLimitOptions) -> None: ...


class RateLimits:
    """Resolve the application's active rate-limit bond at operation time."""

    def __init__(self, bonds: BondRegistry) -> None:
        self._bonds = bonds
        self._bonds.expect_bond(_BOND_TYPE)

    def set_provider(self, provider: RateLimitProvider) -> None:
        self._bonds.bond(_BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self._bonds.is_bonded(_BOND_TYPE)

    def get_provider(self) -> RateLimitProvider:
        try:
            return self._bonds.require(_BOND_TYPE, as_type=RateLimitProvider)
        except LookupError as error:
            message = I18n(self._bonds).translate(
                "rateLimit.error.noProvider",
                default="Rate-limit provider not configured. Bond one first using bond('rate-limit', provider).",
            )
            raise LookupError(message) from error

    async def check(self, key: str) -> RateLimitResult:
        return await self.get_provider().check(key)

    async def consume(
        self,
        key: str,
        cost: int = 1,
        *,
        window_ms: int | None = None,
        maximum: int | None = None,
    ) -> RateLimitResult:
        provider = self.get_provider()
        if window_ms is None and maximum is None:
            return await provider.consume(key, cost)
        return await provider.consume(key, cost, window_ms=window_ms, maximum=maximum)

    async def refund(self, key: str, cost: int = 1) -> None:
        await self.get_provider().refund(key, cost)

    async def reset(self, key: str) -> None:
        await self.get_provider().reset(key)

    async def get_remaining(self, key: str) -> int:
        return await self.get_provider().get_remaining(key)

    def configure(self, options: RateLimitOptions) -> None:
        self.get_provider().configure(options)


def create_rate_limit_middleware(
    bonds: BondRegistry, options: RateLimitOptions | None = None
) -> Callable[[ASGIApp], ASGIApp]:
    """Create an ASGI rate-limit middleware for the selected app."""
    from molecule_api.rate_limit_middleware import RateLimitMiddleware

    return lambda app: RateLimitMiddleware(app, bonds=bonds, options=options)


def rate_limit_headers(result: RateLimitResult) -> dict[str, str]:
    headers = {
        "RateLimit-Limit": str(result.total),
        "RateLimit-Remaining": str(result.remaining),
        "RateLimit-Reset": str(result.reset_epoch_seconds),
    }
    if not result.allowed:
        headers["Retry-After"] = str(
            1 if result.retry_after is None else result.retry_after
        )
    return headers


def rate_limit_cost(cost: int) -> None:
    """Reject non-integer, zero, negative and out-of-range request costs."""
    if type(cost) is not int or not 0 < cost <= _SAFE_INTEGER:
        raise ValueError("Rate limit cost must be a positive safe integer")


def rate_limit_result(
    allowed: bool, used: int, maximum: int, now: int, reset_at: int
) -> RateLimitResult:
    """Build the shared result using millisecond timestamps."""
    retry = None if allowed else max(1, -(-(reset_at - now) // 1000))
    expires = min(reset_at / 1000, _MAX_RESET.timestamp())
    return RateLimitResult(
        allowed,
        max(0, maximum - used),
        maximum,
        _MAX_RESET
        if expires == _MAX_RESET.timestamp()
        else datetime.fromtimestamp(expires, UTC),
        retry,
        reset_at,
    )
