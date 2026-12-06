"""Memcached cache operations with scoped clears and tag invalidation."""

import asyncio
import json
import math
import os
import time
from collections.abc import Awaitable, Callable, Iterable
from hashlib import sha256
from typing import Any, TypeVar
from urllib.parse import urlsplit
from uuid import uuid4

from aiomcache import Client
from aiomcache.exceptions import ClientException

from molecule_api.cache import DEFAULT_CACHE_OPTIONS, CacheOptions

T = TypeVar("T")
_MISSING = object()
_UNAVAILABLE = (OSError, TimeoutError, ClientException)
_MAX_RELATIVE_TTL = 30 * 24 * 60 * 60


class MemcachedCache:
    """Share a namespace across processes without clearing unrelated keys."""

    def __init__(
        self,
        servers: str = "127.0.0.1:11211",
        *,
        prefix: str = "molecule:",
        timeout: float = 2,
    ) -> None:
        targets = [urlsplit(f"//{target.strip()}") for target in servers.split(",")]
        if any(
            not target.hostname
            or target.path
            or target.username
            or target.query
            or target.fragment
            for target in targets
        ):
            raise ValueError(
                "Memcached servers must be comma-separated host:port values"
            )
        self._clients = tuple(
            Client(target.hostname, target.port or 11211) for target in targets
        )
        self._root = sha256(prefix.encode()).hexdigest().encode()
        self._timeout = timeout

    @classmethod
    def from_environment(cls) -> "MemcachedCache":
        servers = os.getenv("MEMCACHED_SERVERS")
        if not servers:
            host = os.getenv("MEMCACHED_HOST", "127.0.0.1")
            port = os.getenv("MEMCACHED_PORT", "11211")
            if ":" in host and not host.startswith("["):
                host = f"[{host}]"
            servers = f"{host}:{port}"
        return cls(servers)

    def _client(self, key: bytes) -> Client:
        digest = sha256(key).digest()
        return self._clients[int.from_bytes(digest[:8], "big") % len(self._clients)]

    async def _run(self, operation: Awaitable[T]) -> T:
        return await asyncio.wait_for(operation, timeout=self._timeout)

    def _key(self, namespace: bytes, kind: bytes, name: str) -> bytes:
        return (
            self._root
            + b":"
            + namespace
            + b":"
            + kind
            + b":"
            + sha256(name.encode()).hexdigest().encode()
        )

    async def _generation(self, key: bytes) -> bytes:
        client = self._client(key)
        for _ in range(3):
            current = await self._run(client.get(key))
            if current is not None:
                return current
            token = uuid4().hex.encode()
            if await self._run(client.add(key, token)):
                return token
        raise ClientException("Memcached could not initialize a generation")

    async def _namespace(self) -> bytes:
        return await self._generation(self._root)

    async def _replace_generation(self, key: bytes) -> None:
        result = await self._run(self._client(key).set(key, uuid4().hex.encode()))
        if not result:
            raise ClientException("Memcached could not update a generation")

    async def _read(self, key: str) -> Any:
        try:
            namespace = await self._namespace()
            target = self._key(namespace, b"value", key)
            raw = await self._run(self._client(target).get(target))
            if raw is None:
                return _MISSING
            value, expiry, tags = json.loads(raw)
            if expiry is not None and expiry <= time.time():
                return _MISSING
            for tag, token in tags.items():
                tag_key = self._key(namespace, b"tag", tag)
                current = await self._run(self._client(tag_key).get(tag_key))
                if current != token.encode():
                    return _MISSING
            return value
        except (*_UNAVAILABLE, ValueError, AttributeError, TypeError):
            return _MISSING

    async def get(self, key: str) -> Any:
        value = await self._read(key)
        return None if value is _MISSING else value

    async def has(self, key: str) -> bool:
        return await self._read(key) is not _MISSING

    async def set(
        self, key: str, value: Any, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None:
        namespace = await self._namespace()
        target = self._key(namespace, b"value", key)
        ttl = options.ttl or 0
        expiry = time.time() + ttl if ttl else None
        lifetime = (
            math.ceil(expiry) if ttl > _MAX_RELATIVE_TTL else max(0, math.ceil(ttl))
        )
        tags = {}
        for tag in dict.fromkeys(options.tags):
            token = await self._generation(self._key(namespace, b"tag", tag))
            tags[tag] = token.decode()
        payload = json.dumps([value, expiry, tags], allow_nan=False).encode()
        if not await self._run(
            self._client(target).set(target, payload, exptime=lifetime)
        ):
            raise ClientException("Memcached did not store the cache entry")

    async def delete(self, key: str) -> bool:
        try:
            target = self._key(await self._namespace(), b"value", key)
            return await self._run(self._client(target).delete(target))
        except _UNAVAILABLE:
            return False

    async def get_many(self, keys: Iterable[str]) -> dict[str, Any]:
        values = {}
        for key in dict.fromkeys(keys):
            value = await self._read(key)
            if value is not _MISSING:
                values[key] = value
        return values

    async def set_many(
        self,
        entries: Iterable[tuple[str, Any]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> None:
        for key, value in entries:
            await self.set(key, value, options)

    async def delete_many(self, keys: Iterable[str]) -> int:
        removed = 0
        for key in keys:
            removed += await self.delete(key)
        return removed

    async def invalidate_tag(self, tag: str) -> None:
        await self._replace_generation(self._key(await self._namespace(), b"tag", tag))

    async def clear(self) -> None:
        await self._replace_generation(self._root)

    async def ping(self) -> None:
        for client in self._clients:
            await self._run(client.version())

    async def close(self) -> None:
        for client in self._clients:
            await client.close()

    async def get_or_set(
        self,
        key: str,
        factory: Callable[[], Awaitable[T]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> T:
        existing = await self._read(key)
        if existing is not _MISSING:
            return existing
        value = await factory()
        await self.set(key, value, options)
        return value
