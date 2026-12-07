"""Redis-backed sliding windows with atomic admission and explicit outage behavior."""

import logging
import os
from collections.abc import Callable
from time import time
from uuid import uuid4

from redis.asyncio import Redis
from redis.exceptions import RedisError

from molecule_api.analytics import Analytics
from molecule_api.logger import Logs
from molecule_api.rate_limit import (
    RateLimitOptions,
    RateLimitResult,
    rate_limit_cost,
    rate_limit_result,
)

logger = logging.getLogger(__name__)
_DEFAULT = RateLimitOptions()
_MAX_SAFE_INTEGER = 2**53 - 1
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
        redis_prefix: str | None = None,
    ) -> None:
        self._client = client
        self._options = options
        self._fail_open = fail_open
        self._clock = clock
        self._redis_prefix = redis_prefix
        self._analytics: Analytics | None = None
        self._logger: Logs | None = None

    @classmethod
    def from_url(cls, url: str, *, fail_open: bool | None = None) -> "RedisRateLimit":
        """Create a Redis bond from an injected connection URL."""
        return cls(
            Redis.from_url(url, socket_timeout=5, socket_connect_timeout=5),
            fail_open=cls._failure_mode(fail_open),
        )

    @classmethod
    def from_environment(
        cls,
        *,
        url: str | None = None,
        host: str | None = None,
        port: int | None = None,
        db: int = 0,
        password: str | None = None,
        key_prefix: str = "rl:",
        fail_open: bool | None = None,
    ) -> "RedisRateLimit":
        """Resolve the public URL or host, port, database and password options."""
        configured_url = os.getenv("REDIS_URL") if url is None else url
        if configured_url:
            client = Redis.from_url(
                configured_url, socket_timeout=5, socket_connect_timeout=5
            )
        else:
            try:
                redis_port = (
                    int(os.getenv("REDIS_PORT", "6379")) if port is None else port
                )
            except ValueError:
                raise ValueError("Redis rate-limit port must be an integer") from None
            client = Redis(
                host=host if host is not None else os.getenv("REDIS_HOST", "localhost"),
                port=redis_port,
                db=db,
                password=os.getenv("REDIS_PASSWORD") if password is None else password,
                socket_timeout=5,
                socket_connect_timeout=5,
            )
        return cls(
            client,
            RateLimitOptions(key_prefix=""),
            fail_open=cls._failure_mode(fail_open),
            redis_prefix=key_prefix,
        )

    @staticmethod
    def _failure_mode(fail_open: bool | None) -> bool:
        return (
            os.getenv("REDIS_RATE_LIMIT_FAIL_MODE") == "open"
            if fail_open is None
            else fail_open
        )

    def set_default_analytics(self, analytics: Analytics) -> None:
        self._analytics = analytics

    def set_default_logger(self, logs: Logs) -> None:
        self._logger = logs

    def _key(self, key: str, options: RateLimitOptions) -> str:
        prefix = options.key_prefix
        if self._redis_prefix is not None and prefix and not prefix.endswith(":"):
            prefix += ":"
        return (self._redis_prefix or "") + prefix + key

    def _report(
        self, operation: str, error: Exception, *, warning: bool = False
    ) -> None:
        diagnostic = f"Redis rate-limit {operation} failed"
        error_name = type(error).__name__
        if self._analytics is not None:
            self._analytics.track_bond_failure(
                "rate-limit-redis", operation, error, public_message=diagnostic
            )
        if self._logger is not None:
            try:
                write = self._logger.warn if warning else self._logger.error
                write(diagnostic, {"errorType": error_name})
                return
            except Exception as sink_error:  # noqa: BLE001 - retain the configured outage policy
                logger.warning(
                    "Redis rate-limit logger failed (%s)", type(sink_error).__name__
                )
        logger.log(
            logging.WARNING if warning else logging.ERROR,
            "%s (%s)",
            diagnostic,
            error_name,
        )

    def _failure(
        self,
        kind: str,
        error: Exception,
        config: RateLimitOptions,
        now: int,
        cost: int = 1,
    ) -> RateLimitResult:
        self._report(kind, error)
        used = 0 if self._fail_open else config.maximum
        return rate_limit_result(
            cost <= config.maximum - used,
            used,
            config.maximum,
            now,
            now + config.window_ms,
        )

    async def _count(self, key: str, config: RateLimitOptions, now: int) -> int:
        count = await self._client.zcount(
            self._key(key, config), f"({now - config.window_ms}", "+inf"
        )
        if type(count) is not int or not 0 <= count <= _MAX_SAFE_INTEGER:
            raise ValueError("Invalid Redis window count")
        return count

    async def check(self, key: str) -> RateLimitResult:
        """Check currently live tokens without consuming one."""
        now, config = int(self._clock() * 1000), self._options
        try:
            count = await self._count(key, config, now)
        except (RedisError, TypeError, ValueError) as error:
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
            reply = await self._client.eval(
                _CONSUME,
                1,
                self._key(key, config),
                now - config.window_ms,
                now,
                config.maximum,
                cost,
                config.window_ms,
                uuid4().hex,
            )
            if not isinstance(reply, (list, tuple)) or len(reply) != 2:
                raise ValueError("Invalid Redis admission reply")
            allowed, count = reply
            if (
                type(allowed) is not int
                or type(count) is not int
                or not 0 <= count <= _MAX_SAFE_INTEGER
                or allowed not in (0, 1)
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
            await self._client.zremrangebyrank(self._key(key, self._options), -cost, -1)
        except RedisError as error:
            self._report("refund", error, warning=True)

    async def reset(self, key: str) -> None:
        """Remove a single shared window."""
        try:
            await self._client.delete(self._key(key, self._options))
        except RedisError as error:
            self._report("reset", error)
            raise

    async def get_remaining(self, key: str) -> int:
        """Read the shared window budget."""
        now, config = int(self._clock() * 1000), self._options
        try:
            count = await self._count(key, config, now)
        except (RedisError, TypeError, ValueError) as error:
            self._report("getRemaining", error)
            return config.maximum if self._fail_open else 0
        return max(0, config.maximum - count)

    def configure(self, options: RateLimitOptions) -> None:
        """Update defaults for future requests."""
        self._options = options

    async def close(self) -> None:
        """Close this rate-limit client's connection pool."""
        await self._client.aclose()
