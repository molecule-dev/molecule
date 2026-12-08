"""Memcached cache operations with scoped clears and tag invalidation."""

import asyncio
import json
import logging
import math
import os
import time
from bisect import bisect_left
from collections.abc import Awaitable, Callable, Iterable, Sequence
from hashlib import md5, sha256
from typing import Any, TypeVar
from urllib.parse import urlsplit
from uuid import uuid4

from aiomcache import FlagClient
from aiomcache.exceptions import ClientException

from molecule_api.cache import (
    DEFAULT_CACHE_OPTIONS,
    CacheOptions,
    register_remote_cache_lifecycle,
)
from molecule_api.config import parse_config_json
from molecule_api.js_values import js_decimal_prefix
from molecule_api.process_lifecycle import ProcessLifecycle
from molecule_api.secrets import SecretDefinition

logger = logging.getLogger(__name__)
T = TypeVar("T")
_MISSING = object()
_UNAVAILABLE = (OSError, TimeoutError, ClientException)
_MAX_RELATIVE_TTL = 30 * 24 * 60 * 60


async def _raw_value(value: bytes, _: int) -> bytes:
    return value


def _key_hash(value: bytes) -> bytes:
    return md5(value, usedforsecurity=False).digest()


def _read_log(raw: bytes | None) -> list[bytes]:
    return [line for line in (raw or b"").replace(b"\\\n", b"\n").split(b"\n") if line]


def _write_log(items: Iterable[bytes]) -> bytes:
    return b"".join(item + b"\\\n" for item in items)


class MemcachedCache:
    """Share a namespace across processes without clearing unrelated keys."""

    secret_definitions = (
        SecretDefinition(
            "MEMCACHED_SERVERS",
            "Memcached servers — Comma-separated host:port list of memcached servers. "
            "molecule.dev runs a Memcached inside your app's container automatically (dev and production) "
            "— set this only to use an external/managed instance. Provisioned automatically in molecule.dev sandboxes.",
            required=False,
            example="localhost:11211",
            default="localhost:11211",
        ),
    )

    def __init__(
        self,
        servers: str | Sequence[str] | None = None,
        *,
        host: str | None = None,
        port: int | None = None,
        prefix: str = "molecule:",
        timeout: float = 2,
        pool_size: int = 10,
    ) -> None:
        if servers is None and host is None and port is None:
            servers = os.getenv("MEMCACHED_SERVERS") or None
        if servers is None:
            address = os.getenv("MEMCACHED_HOST", "localhost") if host is None else host
            listen_port = os.getenv("MEMCACHED_PORT", "11211") if port is None else port
            if ":" in address and not address.startswith("["):
                address = f"[{address}]"
            servers = f"{address}:{listen_port}"
        supplied = servers.split(",") if isinstance(servers, str) else servers
        clients: list[FlagClient[bytes]] = []
        addresses = []
        try:
            for server in supplied:
                target = urlsplit(f"//{server.strip()}")
                if (
                    not target.hostname
                    or target.path
                    or target.username is not None
                    or target.query
                    or target.fragment
                    or target.port == 0
                ):
                    raise ValueError
                server_port = target.port or 11211
                clients.append(
                    FlagClient(
                        target.hostname,
                        server_port,
                        pool_size=pool_size,
                        get_flag_handler=_raw_value,
                    )
                )
                addresses.append(
                    target.hostname
                    if server_port == 11211
                    else f"{target.hostname}:{server_port}"
                )
            if not clients:
                raise ValueError
        except ValueError:
            raise ValueError(
                "Memcached servers must be comma-separated host:port values"
            ) from None
        self._clients = tuple(clients)
        ring = {}
        # Match the Node provider's default ketama points for shared server lists.
        for client, address in zip(clients, addresses, strict=True):
            for point in range(40):
                digest = _key_hash(f"{address}-{point}".encode())
                for offset in range(0, len(digest), 4):
                    number = int.from_bytes(digest[offset : offset + 4], "little")
                    ring.setdefault(number, client)
        self._ring = ring
        self._points = sorted(ring)
        self._prefix = prefix.encode()
        self._version_key = self._prefix + b"__version__"
        self._root = sha256(prefix.encode()).hexdigest().encode()
        self._timeout = timeout

    @classmethod
    def from_environment(cls, **options: Any) -> "MemcachedCache":
        return cls(**options)

    def register_lifecycle(self, lifecycle: ProcessLifecycle) -> None:
        register_remote_cache_lifecycle(
            lifecycle,
            description="Memcached answers a cache read",
            ping=self.ping,
            close=self.close,
        )

    def _legacy_client(self, key: bytes) -> FlagClient[bytes]:
        digest = sha256(key).digest()
        return self._clients[int.from_bytes(digest[:8], "big") % len(self._clients)]

    def _wire_key(self, key: bytes) -> bytes:
        if len(key) > 250:
            return _key_hash(key).hex().encode()
        return key

    def _client(self, key: bytes) -> FlagClient[bytes]:
        if len(self._clients) == 1:
            return self._clients[0]
        number = int.from_bytes(_key_hash(key)[:4], "little")
        index = bisect_left(self._points, number) % len(self._points)
        return self._ring[self._points[index]]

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

    async def _replace_generation(self, key: bytes) -> None:
        result = await self._run(
            self._legacy_client(key).set(key, uuid4().hex.encode())
        )
        if not result:
            raise ClientException("Memcached could not update a generation")

    async def _legacy_namespace(self) -> bytes | None:
        return await self._run(self._legacy_client(self._root).get(self._root))

    async def _read_legacy(self, key: str) -> Any:
        namespace = await self._legacy_namespace()
        if namespace is None:
            return _MISSING
        target = self._key(namespace, b"value", key)
        raw = await self._run(self._legacy_client(target).get(target))
        if raw is None:
            return _MISSING
        try:
            value, expiry, tags = json.loads(raw)
            if expiry is not None and expiry <= time.time():
                return _MISSING
            for tag, token in tags.items():
                tag_key = self._key(namespace, b"tag", tag)
                current = await self._run(self._legacy_client(tag_key).get(tag_key))
                if current != token.encode():
                    return _MISSING
            return value
        except (ValueError, AttributeError, TypeError):
            return _MISSING

    async def _get(self, key: bytes) -> bytes | None:
        target = self._wire_key(key)
        return await self._run(self._client(target).get(target))

    async def _get_entry(self, key: bytes) -> tuple[bytes | None, int | None]:
        target = self._wire_key(key)
        return await self._run(self._client(target).gets(target))

    @staticmethod
    def _expiry_key(key: bytes, token: int) -> bytes:
        return (
            b"_molecule_expiry:"
            + sha256(key).hexdigest().encode()
            + f":{token}".encode()
        )

    async def _delete(self, key: bytes) -> bool:
        target = self._wire_key(key)
        return await self._run(self._client(target).delete(target))

    async def _store(self, key: bytes, value: bytes, lifetime: int = 0) -> None:
        target = self._wire_key(key)
        if not await self._run(
            self._client(target).set(target, value, exptime=lifetime)
        ):
            raise ClientException("Memcached did not store the cache entry")

    async def _version(self) -> int:
        key = self._wire_key(self._version_key)
        client = self._client(key)
        raw = await self._run(client.get(key))
        if raw is None:
            if await self._run(client.add(key, b"1")):
                return 1
            raw = await self._run(client.get(key))
        return max(1, js_decimal_prefix((raw or b"").decode(errors="replace")))

    async def _namespace(self) -> bytes:
        return self._prefix + f"v{await self._version()}:".encode()

    async def _read(self, key: str) -> Any:
        try:
            entry = await self._namespace() + key.encode()
            raw, token = await self._get_entry(entry)
            if raw is not None:
                if token is not None:
                    expires = await self._get(self._expiry_key(entry, token))
                    if expires is not None and float(expires) <= time.time():
                        return _MISSING
                value = raw.decode(errors="replace")
                try:
                    return parse_config_json(value)
                except (ValueError, RecursionError):
                    return value
            return await self._read_legacy(key)
        except _UNAVAILABLE as error:
            logger.warning("Memcached read failed (%s)", type(error).__name__)
            return _MISSING

    async def _delete_legacy(self, key: str) -> bool:
        namespace = await self._legacy_namespace()
        if namespace is None:
            return False
        target = self._key(namespace, b"value", key)
        return await self._run(self._legacy_client(target).delete(target))

    async def _append_tag(self, key: bytes, member: bytes) -> None:
        target = self._wire_key(key)
        client = self._client(target)
        item = _write_log((member,))
        for _ in range(4):
            if await self._run(client.append(target, item)):
                return
            if await self._run(client.add(target, item)):
                return
        raise ClientException("Memcached could not add a tag member")

    async def _detach(self, namespace: bytes, key: bytes) -> None:
        index = namespace + b"_tags:" + key
        tags = _read_log(await self._get(index))
        entry = namespace + key
        for tag in tags:
            target = self._wire_key(namespace + b"_tag:" + tag)
            client = self._client(target)
            for _ in range(4):
                raw, token = await self._run(client.gets(target))
                if raw is None or token is None:
                    break
                log = _read_log(raw)
                if entry not in log:
                    break
                filtered = _write_log(member for member in log if member != entry)
                if await self._run(client.cas(target, filtered, token)):
                    break
        if tags:
            await self._delete(index)

    async def get(self, key: str) -> Any:
        value = await self._read(key)
        return None if value is _MISSING else value

    async def has(self, key: str) -> bool:
        return await self._read(key) is not _MISSING

    async def set(
        self, key: str, value: Any, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None:
        requested_ttl = options.ttl or 0
        if requested_ttl < 0:
            await self.delete(key)
            return
        ttl = math.ceil(requested_ttl)
        lifetime = math.floor(time.time()) + ttl if ttl > _MAX_RELATIVE_TTL else ttl
        namespace = await self._namespace()
        name = key.encode()
        entry = namespace + name
        payload = json.dumps(value, allow_nan=False, separators=(",", ":")).encode()
        tags = [tag.encode() for tag in dict.fromkeys(options.tags)]
        await self._detach(namespace, name)
        expiry = time.time() + requested_ttl
        await self._store(entry, payload, lifetime)
        if requested_ttl != ttl:
            raw, token = await self._get_entry(entry)
            if raw == payload and token is not None:
                await self._store(
                    self._expiry_key(entry, token), str(expiry).encode(), lifetime
                )
        if tags:
            await self._store(namespace + b"_tags:" + name, _write_log(tags), lifetime)
            for tag in tags:
                await self._append_tag(namespace + b"_tag:" + tag, entry)
        await self._delete_legacy(key)

    async def delete(self, key: str) -> bool:
        try:
            namespace = await self._namespace()
            name = key.encode()
            await self._detach(namespace, name)
            removed = await self._delete(namespace + name)
            return await self._delete_legacy(key) or removed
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
        try:
            namespace = await self._namespace()
            label = tag.encode()
            target = self._wire_key(namespace + b"_tag:" + label)
            client = self._client(target)
            for _ in range(4):
                raw, token = await self._run(client.gets(target))
                if not raw or token is None:
                    break
                if await self._run(client.cas(target, b"", token)):
                    for entry in set(_read_log(raw)):
                        if not entry.startswith(namespace):
                            continue
                        name = entry[len(namespace) :]
                        if label in _read_log(
                            await self._get(namespace + b"_tags:" + name)
                        ):
                            await self._detach(namespace, name)
                            await self._delete(entry)
                    break
            legacy = await self._legacy_namespace()
            if legacy is not None:
                await self._replace_generation(self._key(legacy, b"tag", tag))
        except _UNAVAILABLE as error:
            logger.warning("Memcached tag invalidation failed (%s)", type(error).__name__)

    async def clear(self) -> None:
        version = await self._version()
        target = self._wire_key(self._version_key)
        client = self._client(target)
        if await self._run(client.incr(target)) is None:
            await self._run(client.add(target, str(version + 1).encode()))
        if await self._legacy_namespace() is not None:
            await self._replace_generation(self._root)

    async def ping(self) -> None:
        for client in self._clients:
            await self._run(client.get(b"__molecule_readiness_probe__"))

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
