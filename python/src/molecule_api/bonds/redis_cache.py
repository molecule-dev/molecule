"""Redis cache provider with prefix isolation and atomic tag maintenance."""

import json
import logging
import math
import os
from collections.abc import Awaitable, Callable, Iterable
from functools import partial
from typing import Any, TypeVar

from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import ExponentialBackoff
from redis.exceptions import RedisError

from molecule_api.bonds.redis_connection import REDIS_SECRET_DEFINITIONS
from molecule_api.cache import (
    DEFAULT_CACHE_OPTIONS,
    CacheOptions,
    register_remote_cache_lifecycle,
)
from molecule_api.config import parse_config_json
from molecule_api.process_lifecycle import ProcessLifecycle

logger = logging.getLogger(__name__)
T = TypeVar("T")

_DETACH = """
local function tags_for(index)
    local raw = redis.pcall('GET', index)
    if type(raw) ~= 'string' then return {} end
    local decoded, tags = pcall(cjson.decode, raw)
    if decoded and type(tags) == 'table' then return tags end
    return {}
end

local function has_tag(index, tag)
    for _, current in ipairs(tags_for(index)) do
        if current == tag then return true end
    end
    return false
end

local function detach(data, index, prefix)
    local logical = string.sub(data, #prefix + 1)
    for _, tag in ipairs(tags_for(index)) do
        if type(tag) == 'string' then
            local tags = prefix .. '_tag:' .. tag
            -- Older Python writers stored full keys. A prefix-like logical
            -- key may share a member with another key using the old format.
            local legacy_alias = string.sub(logical, 1, #prefix) == prefix
                and has_tag(prefix .. '_tags:' .. string.sub(logical, #prefix + 1), tag)
            if not legacy_alias then redis.call('SREM', tags, logical) end
            if not has_tag(prefix .. '_tags:' .. data, tag) then
                redis.call('SREM', tags, data)
            end
        end
    end
    redis.call('DEL', index)
end
"""
_SET = (
    _DETACH
    + """
local data, index = KEYS[1], KEYS[2]
local prefix, value, ttl, tags = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4]
detach(data, index, prefix)
if ttl > 0 then redis.call('PSETEX', data, ttl, value)
else redis.call('SET', data, value) end
local members = cjson.decode(tags)
if #members > 0 then
    local logical = string.sub(data, #prefix + 1)
    for _, tag in ipairs(members) do redis.call('SADD', prefix .. '_tag:' .. tag, logical) end
    if ttl > 0 then redis.call('PSETEX', index, ttl, tags)
    else redis.call('SET', index, tags) end
end
return 1
"""
)
_DELETE = (
    _DETACH
    + """
detach(KEYS[1], KEYS[2], ARGV[1])
return redis.call('DEL', KEYS[1])
"""
)
_INVALIDATE = (
    _DETACH
    + """
local prefix, tag = ARGV[1], ARGV[2]
local function invalidate(data, index)
    if has_tag(index, tag) then
        detach(data, index, prefix)
        redis.call('DEL', data)
    end
end
for _, member in ipairs(redis.call('SMEMBERS', KEYS[1])) do
    invalidate(prefix .. member, prefix .. '_tags:' .. member)
    if string.sub(member, 1, #prefix) == prefix then
        invalidate(member, prefix .. '_tags:' .. string.sub(member, #prefix + 1))
    end
end
return redis.call('DEL', KEYS[1])
"""
)


def create_client(
    url: str | None = None,
    *,
    host: str | None = None,
    port: int | None = None,
    password: str | None = None,
    db: int | None = None,
    timeout: float = 5,
    command_timeout_ms: float | None = None,
    max_retries_per_request: int | None = None,
    enable_offline_queue: bool = True,
) -> Redis:
    """Create an unprefixed Redis client using explicit connection settings first."""
    manual_target = any(value is not None for value in (host, port, password, db))
    target = url
    if target is None and not manual_target:
        target = os.getenv("REDIS_URL")
    if max_retries_per_request is not None and max_retries_per_request < 0:
        raise ValueError("The Redis retry count must be nonnegative.")
    options: dict[str, Any] = {
        "socket_connect_timeout": timeout,
        "socket_timeout": timeout
        if command_timeout_ms is None
        else command_timeout_ms / 1000,
    }
    if not enable_offline_queue or max_retries_per_request is not None:
        retries = (max_retries_per_request or 0) if enable_offline_queue else 0
        options["retry"] = Retry(ExponentialBackoff(cap=2, base=0.05), retries)
    if target:
        return Redis.from_url(target, **options)
    return Redis(
        host=os.getenv("REDIS_HOST", "localhost") if host is None else host,
        port=int(os.getenv("REDIS_PORT", "6379")) if port is None else port,
        password=os.getenv("REDIS_PASSWORD") if password is None else password,
        db=0 if db is None else db,
        **options,
    )


class RedisCache:
    """Store JSON entries with TTL and scope all operations to one key prefix."""

    secret_definitions = REDIS_SECRET_DEFINITIONS

    def __init__(
        self, client: Redis | Callable[[], Redis], *, prefix: str = "molecule:"
    ) -> None:
        if not prefix:
            raise ValueError("A Redis cache needs a non-empty key prefix")
        self._connection = None if callable(client) else client
        self._create_connection = client if callable(client) else None
        self._prefix = prefix

    @property
    def _client(self) -> Redis:
        if self._connection is None:
            assert callable(self._create_connection)
            self._connection = self._create_connection()
        return self._connection

    @classmethod
    def from_url(
        cls, url: str, *, prefix: str = "molecule:", timeout: float = 5
    ) -> "RedisCache":
        """Create a Redis bond from an application-provided connection URL."""
        return cls(create_client(url, timeout=timeout), prefix=prefix)

    @classmethod
    def from_environment(
        cls, url: str | None = None, *, prefix: str = "molecule:", **options: Any
    ) -> "RedisCache":
        """Build an isolated cache from a URL, individual settings or the environment."""
        return cls(partial(create_client, url, **options), prefix=prefix)

    def register_lifecycle(self, lifecycle: ProcessLifecycle) -> None:
        register_remote_cache_lifecycle(
            lifecycle,
            description="Redis answers a cache read",
            ping=self.ping,
            close=self.close,
        )

    def default_provider_created(self) -> bool:
        """Report whether this app's provider has created its Redis client."""
        return self._connection is not None

    def _keys(self, key: str) -> tuple[str, str]:
        if key.startswith(("_tag:", "_tags:")):
            raise ValueError("This Redis cache key is reserved for its tag index")
        return self._prefix + key, self._prefix + "_tags:" + key

    @staticmethod
    def _decode(raw: bytes | str) -> Any:
        value = raw.decode(errors="replace") if isinstance(raw, bytes) else raw
        try:
            return parse_config_json(value)
        except (ValueError, RecursionError):
            # The TypeScript Redis bond leaves existing non-JSON values readable.
            return value

    @staticmethod
    def _log(operation: str, error: RedisError) -> None:
        logger.warning(
            "Redis %s failed (%s), treating the read as a cache miss",
            operation,
            type(error).__name__,
        )

    async def get(self, key: str) -> Any:
        """Return a warmed cache entry or treat a failed read as a miss."""
        data, _ = self._keys(key)
        try:
            raw = await self._client.get(data)
        except RedisError as error:
            self._log("get", error)
            return None
        return self._decode(raw) if raw is not None else None

    def _set_args(self, key: str, value: Any, options: CacheOptions) -> tuple:
        if options.ttl is not None and options.ttl < 0:
            raise ValueError("Redis TTL must be non-negative")
        ttl = math.ceil(options.ttl * 1000) if options.ttl else 0
        return (
            *self._keys(key),
            self._prefix,
            json.dumps(value, allow_nan=False, separators=(",", ":")),
            ttl,
            json.dumps(list(dict.fromkeys(options.tags))),
        )

    async def set(
        self, key: str, value: Any, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None:
        """Atomically replace a value and its tag memberships."""
        await self._client.eval(_SET, 2, *self._set_args(key, value, options))

    async def delete(self, key: str) -> bool:
        """Delete an entry and detach all its tag memberships."""
        return bool(await self._client.eval(_DELETE, 2, *self._keys(key), self._prefix))

    async def has(self, key: str) -> bool:
        """Check whether an entry exists, treating outages as misses."""
        data, _ = self._keys(key)
        try:
            return bool(await self._client.exists(data))
        except RedisError as error:
            self._log("has", error)
            return False

    async def get_many(self, keys: Iterable[str]) -> dict[str, Any]:
        """Batch-read the existing entries."""
        names = list(keys)
        if not names:
            return {}
        try:
            values = await self._client.mget([self._keys(key)[0] for key in names])
        except RedisError as error:
            self._log("get_many", error)
            return {}
        return {
            key: self._decode(raw)
            for key, raw in zip(names, values, strict=True)
            if raw is not None
        }

    async def set_many(
        self,
        entries: Iterable[tuple[str, Any]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> None:
        """Apply a batch of entries in one Redis transaction."""
        async with self._client.pipeline() as transaction:
            for key, value in entries:
                transaction.eval(_SET, 2, *self._set_args(key, value, options))
            await transaction.execute()

    async def delete_many(self, keys: Iterable[str]) -> int:
        """Batch-delete entries and count how many existed."""
        async with self._client.pipeline() as transaction:
            for key in keys:
                transaction.eval(_DELETE, 2, *self._keys(key), self._prefix)
            return sum(await transaction.execute())

    async def invalidate_tag(self, tag: str) -> None:
        """Remove only entries that currently carry this tag."""
        await self._client.eval(
            _INVALIDATE, 1, self._prefix + "_tag:" + tag, self._prefix, tag
        )

    async def clear(self) -> None:
        """Clear this provider's prefix while preserving the other Redis data."""
        escaped = "".join(
            "\\" + char if char in "*?[]\\" else char for char in self._prefix
        )
        batch = []
        async for key in self._client.scan_iter(match=escaped + "*", count=200):
            batch.append(key)
            if len(batch) == 200:
                await self._client.unlink(*batch)
                batch.clear()
        if batch:
            await self._client.unlink(*batch)

    async def close(self) -> None:
        """Close the Redis client connection pool."""
        connection = self._connection
        if connection is not None:
            if self._create_connection is not None:
                self._connection = None
            await connection.aclose()

    async def ping(self) -> None:
        """Check Redis availability and propagate connection errors."""
        await self._client.ping()

    async def get_or_set(
        self,
        key: str,
        factory: Callable[[], Awaitable[T]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> T:
        """Load a cache-aside value on a miss."""
        cached = await self.get_many([key])
        if key in cached:
            return cached[key]
        value = await factory()
        await self.set(key, value, options)
        return value
