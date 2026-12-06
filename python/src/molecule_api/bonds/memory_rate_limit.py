"""Bounded, process-local fixed-window rate limiting."""

from collections.abc import Callable
from dataclasses import dataclass
from time import time

from molecule_api.rate_limit import (
    RateLimitOptions,
    RateLimitResult,
    rate_limit_cost,
    rate_limit_result,
)

_DEFAULT = RateLimitOptions()


@dataclass
class _Bucket:
    start: int
    window: int
    count: int = 0


class MemoryRateLimit:
    """Enforce per-key budgets and reclaim expired buckets without evicting active limits."""

    def __init__(
        self,
        options: RateLimitOptions = _DEFAULT,
        *,
        capacity: int = 10000,
        clock: Callable[[], float] = time,
    ) -> None:
        if capacity < 1:
            raise ValueError("Rate limit capacity must be positive")
        self._options = options
        self._capacity = capacity
        self._clock = clock
        self._buckets: dict[str, _Bucket] = {}

    def _now(self) -> int:
        return int(self._clock() * 1000)

    def _bucket(self, key: str, now: int, window: int, maximum: int) -> _Bucket:
        old = self._buckets.get(key)
        if old is not None and now < old.start + window:
            return old
        self._buckets.pop(key, None)
        if len(self._buckets) >= self._capacity:
            for stored_key, stored in tuple(self._buckets.items()):
                if now >= stored.start + stored.window:
                    del self._buckets[stored_key]
            if len(self._buckets) >= self._capacity:
                oldest_reset = min(
                    bucket.start + bucket.window for bucket in self._buckets.values()
                )
                return _Bucket(max(now, oldest_reset) - window, window, count=maximum)
        return _Bucket(now, window)

    async def check(self, key: str) -> RateLimitResult:
        """Read the budget without consuming any tokens."""
        config, now = self._options, self._now()
        bucket = self._bucket(
            config.key_prefix + key, now, config.window_ms, config.maximum
        )
        return rate_limit_result(
            bucket.count < config.maximum,
            bucket.count,
            config.maximum,
            now,
            bucket.start + config.window_ms,
        )

    async def consume(
        self,
        key: str,
        cost: int = 1,
        *,
        window_ms: int | None = None,
        maximum: int | None = None,
    ) -> RateLimitResult:
        """Check and consume within one process-local operation."""
        rate_limit_cost(cost)
        current = self._options
        config = RateLimitOptions(
            current.window_ms if window_ms is None else window_ms,
            current.maximum if maximum is None else maximum,
            current.key_prefix,
        )
        now = self._now()
        key = config.key_prefix + key
        bucket = self._bucket(key, now, config.window_ms, config.maximum)
        allowed = bucket.count + cost <= config.maximum
        if allowed:
            bucket.count += cost
            bucket.window = config.window_ms
            self._buckets[key] = bucket
        return rate_limit_result(
            allowed, bucket.count, config.maximum, now, bucket.start + config.window_ms
        )

    async def refund(self, key: str, cost: int = 1) -> None:
        """Refund tokens in a live window without creating a bucket."""
        if cost <= 0:
            return
        rate_limit_cost(cost)
        key = self._options.key_prefix + key
        bucket = self._buckets.get(key)
        if bucket is not None and self._now() < bucket.start + bucket.window:
            bucket.count = max(0, bucket.count - cost)
            if not bucket.count:
                del self._buckets[key]

    async def reset(self, key: str) -> None:
        """Remove a single budget bucket."""
        self._buckets.pop(self._options.key_prefix + key, None)

    async def get_remaining(self, key: str) -> int:
        """Return the unconsumed part of the current budget."""
        return (await self.check(key)).remaining

    def configure(self, options: RateLimitOptions) -> None:
        """Apply new default limits without mutating per-call overrides."""
        self._options = options
