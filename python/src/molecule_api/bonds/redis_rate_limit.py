"""Redis-backed sliding windows with atomic admission and explicit outage behavior."""

import logging
from collections.abc import Callable
from time import time
from uuid import uuid4

from redis.asyncio import Redis
from redis.exceptions import RedisError

from molecule_api.rate_limit import (
    RateLimitOptions,
    RateLimitResult,
    rate_limit_cost,
    rate_limit_result,
)

logger = logging.getLogger(__name__)
_DEFAULT = RateLimitOptions()
_CONSUME = """
local windowStart, now, maximum, cost, window = tonumber(ARGV[1]), ARGV[2], tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', windowStart)
local count = redis.call('ZCARD', KEYS[1])
if count + cost > maximum then return {0, count} end
for i = 1, cost do redis.call('ZADD', KEYS[1], now, ARGV[6] .. ':' .. i) end
redis.call('PEXPIRE', KEYS[1], window)
return {1, count + cost}
"""


class RedisRateLimit:
    """Load and update rate-limit windows on a shared Redis server."""

    def __init__(
        self,
        client: Redis,
        options: RateLimitOptions = _DEFAULT,
        *,
        fail_open: bool = False,
        clock: Callable[[], float] = time,
    ) -> None:
        self._client = client
        self._options = options
        self._fail_open = fail_open
        self._clock = clock

    @classmethod
    def from_url(cls, url: str, *, fail_open: bool = False) -> "RedisRateLimit":
        """Create a Redis bond from an injected connection URL."""
        return cls(
            Redis.from_url(url, socket_timeout=5, socket_connect_timeout=5),
            fail_open=fail_open,
        )

    def _failure(
        self,
        kind: str,
        error: Exception,
        config: RateLimitOptions,
        now: int,
        cost: int = 0,
    ) -> RateLimitResult:
        logger.warning("Redis rate-limit %s failed (%s)", kind, type(error).__name__)
        used = cost if self._fail_open else config.maximum
        return rate_limit_result(
            self._fail_open, used, config.maximum, now, now + config.window_ms
        )

    async def check(self, key: str) -> RateLimitResult:
        """Check currently live tokens without consuming one."""
        now, config = int(self._clock() * 1000), self._options
        try:
            count = await self._client.zcount(
                config.key_prefix + key, f"({now - config.window_ms}", "+inf"
            )
        except RedisError as error:
            return self._failure("check", error, config, now)
        return rate_limit_result(
            count < config.maximum, count, config.maximum, now, now + config.window_ms
        )

    async def consume(
        self,
        key: str,
        cost: int = 1,
        *,
        window_ms: int | None = None,
        maximum: int | None = None,
    ) -> RateLimitResult:
        """Atomically prune expired tokens, set admission, and store the accepted cost."""
        rate_limit_cost(cost)
        current = self._options
        config = RateLimitOptions(
            current.window_ms if window_ms is None else window_ms,
            current.maximum if maximum is None else maximum,
            current.key_prefix,
        )
        if 1000 < cost <= config.maximum:
            raise ValueError(
                "A Redis rate limit operation can consume at most 1000 tokens"
            )
        now = int(self._clock() * 1000)
        try:
            allowed, count = await self._client.eval(
                _CONSUME,
                1,
                config.key_prefix + key,
                now - config.window_ms,
                now,
                config.maximum,
                cost,
                config.window_ms,
                uuid4().hex,
            )
            if (
                allowed not in (0, 1)
                or count < 0
                or (allowed and not cost <= count <= config.maximum)
            ):
                raise ValueError("Invalid Redis admission reply")
        except (RedisError, TypeError, ValueError) as error:
            return self._failure("consume", error, config, now, cost)
        return rate_limit_result(
            bool(allowed), count, config.maximum, now, now + config.window_ms
        )

    async def refund(self, key: str, cost: int = 1) -> None:
        """Remove the newest tokens, leaving failures to expire naturally."""
        if cost <= 0:
            return
        rate_limit_cost(cost)
        try:
            await self._client.zremrangebyrank(
                self._options.key_prefix + key, -cost, -1
            )
        except RedisError as error:
            logger.warning("Redis rate-limit refund failed (%s)", type(error).__name__)

    async def reset(self, key: str) -> None:
        """Remove a single shared window."""
        await self._client.delete(self._options.key_prefix + key)

    async def get_remaining(self, key: str) -> int:
        """Read the shared window budget."""
        return (await self.check(key)).remaining

    def configure(self, options: RateLimitOptions) -> None:
        """Update defaults for future requests."""
        self._options = options

    async def close(self) -> None:
        """Close this rate-limit client's connection pool."""
        await self._client.aclose()
