"""Rate-limit options, normalized results and provider contracts."""

import math
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol, runtime_checkable

_SAFE_INTEGER = 2**53 - 1


@dataclass(frozen=True)
class RateLimitOptions:
    """Window duration, request budget, and key prefix."""

    window_ms: int = 60_000
    maximum: int = 100
    key_prefix: str = "rl:"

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


def rate_limit_cost(cost: int) -> None:
    """Reject non-integer, zero, negative and out-of-range request costs."""
    if type(cost) is not int or not 0 < cost <= _SAFE_INTEGER:
        raise ValueError("Rate limit cost must be a positive safe integer")


def rate_limit_result(
    allowed: bool, used: int, maximum: int, now: int, reset_at: int
) -> RateLimitResult:
    """Build the shared result using millisecond timestamps."""
    retry = None if allowed else max(1, math.ceil((reset_at - now) / 1000))
    return RateLimitResult(
        allowed,
        max(0, maximum - used),
        maximum,
        datetime.fromtimestamp(reset_at / 1000, UTC),
        retry,
    )
