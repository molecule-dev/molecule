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
    window_ms: int
    maximum: int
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

    def _bucket(
        self,
        key: str,
        now: int,
        window_ms: int | None = None,
        maximum: int | None = None,
    ) -> _Bucket:
        old = self._buckets.get(key)
        if old is not None and now - old.start < old.window_ms:
            return old
        self._buckets.pop(key, None)
        effective_window = self._options.window_ms if window_ms is None else window_ms
        effective_max = self._options.maximum if maximum is None else maximum
        if len(self._buckets) >= self._capacity:
            earliest_reset: int | None = None
            earliest_start = now
            earliest_window = effective_window
            reclaimed = False
            for existing_key, entry in list(self._buckets.items()):
                if now - entry.start >= entry.window_ms:
                    del self._buckets[existing_key]
                    reclaimed = True
                    break
                reset = entry.start + entry.window_ms
                if earliest_reset is None or reset < earliest_reset:
                    earliest_reset = reset
                    earliest_start = entry.start
                    earliest_window = entry.window_ms
            if not reclaimed:
                return _Bucket(
                    earliest_start,
                    earliest_window,
                    effective_max,
                    count=effective_max,
                )
        return _Bucket(now, effective_window, effective_max)

    async def check(self, key: str) -> RateLimitResult:
        """Read the budget without consuming any tokens."""
        config, now = self._options, self._now()
        bucket = self._bucket(config.key_prefix + key, now)
        return rate_limit_result(
            bucket.count < bucket.maximum,
            bucket.count,
            bucket.maximum,
            now,
            bucket.start + bucket.window_ms,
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
        full_key = config.key_prefix + key
        bucket = self._bucket(full_key, now, config.window_ms, config.maximum)
        effective_window = (
            bucket.window_ms if window_ms is None else config.window_ms
        )
        effective_max = bucket.maximum if maximum is None else config.maximum
        allowed = bucket.count + cost <= effective_max
        if allowed:
            bucket.window_ms = effective_window
            bucket.maximum = effective_max
            bucket.count += cost
            self._buckets[full_key] = bucket
        return rate_limit_result(
            allowed,
            bucket.count,
            effective_max,
            now,
            bucket.start + effective_window,
        )

    async def refund(self, key: str, cost: int = 1) -> None:
        """Refund tokens in a live window without creating a bucket."""
        if cost <= 0:
            return
        rate_limit_cost(cost)
        full_key = self._options.key_prefix + key
        bucket = self._buckets.get(full_key)
        if bucket is not None and self._now() - bucket.start < bucket.window_ms:
            bucket.count = max(0, bucket.count - cost)
            if not bucket.count:
                del self._buckets[full_key]

    async def reset(self, key: str) -> None:
        """Remove a single budget bucket."""
        self._buckets.pop(self._options.key_prefix + key, None)

    async def get_remaining(self, key: str) -> int:
        """Return the unconsumed part of the current budget."""
        return (await self.check(key)).remaining

    def configure(self, options: RateLimitOptions) -> None:
        """Apply new default limits without mutating per-call overrides."""
        self._options = options
