"""A bounded in-process LRU cache with TTL and tag invalidation."""

import asyncio
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from time import monotonic
from typing import Any, TypeVar
from weakref import ReferenceType, ref

from molecule_api.cache import DEFAULT_CACHE_OPTIONS, CacheOptions

T = TypeVar("T")


@dataclass
class _Entry:
    value: Any
    expires: float | None
    tags: tuple[str, ...]


def _cleanup(cache_ref: ReferenceType["MemoryCache"]) -> None:
    cache = cache_ref()
    if cache is not None:
        cache._sweep()


class MemoryCache:
    """Keep expiration and tag indexes consistent on replacement and eviction."""

    def __init__(
        self,
        *,
        max_size: int = 1000,
        default_ttl: float | None = None,
        cleanup_interval_ms: float = 60_000,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        if max_size < 1:
            raise ValueError("max_size must be positive")
        self._entries: OrderedDict[str, _Entry] = OrderedDict()
        self._by_tag: dict[str, set[str]] = {}
        self._max_size = max_size
        self._default_ttl = default_ttl
        self._clock = clock
        self._cleanup_interval = cleanup_interval_ms / 1000
        self._cleanup_timer: asyncio.TimerHandle | None = None

    def _schedule_cleanup(self) -> None:
        if self._cleanup_interval > 0 and self._entries and self._cleanup_timer is None:
            self._cleanup_timer = asyncio.get_running_loop().call_later(
                self._cleanup_interval, _cleanup, ref(self)
            )

    def _sweep(self) -> None:
        self._cleanup_timer = None
        now = self._clock()
        for key, entry in tuple(self._entries.items()):
            if entry.expires is not None and entry.expires <= now:
                self._remove(key)
        self._schedule_cleanup()

    def _remove(self, key: str) -> bool:
        entry = self._entries.pop(key, None)
        if entry is None:
            return False
        for tag in entry.tags:
            keys = self._by_tag[tag]
            keys.remove(key)
            if not keys:
                del self._by_tag[tag]
        return True

    def _get(self, key: str, *, refresh: bool = True) -> _Entry | None:
        entry = self._entries.get(key)
        if entry is not None:
            if entry.expires is not None and entry.expires <= self._clock():
                self._remove(key)
                return None
            if refresh:
                self._entries.move_to_end(key)
        return entry

    async def get(self, key: str) -> Any:
        """Read an entry and update its recency."""
        entry = self._get(key)
        return entry.value if entry is not None else None

    async def set(
        self, key: str, value: Any, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None:
        """Replace an entry and the complete set of its tags."""
        self._remove(key)
        if len(self._entries) >= self._max_size:
            self._remove(next(iter(self._entries)))
        lifetime = self._default_ttl if options.ttl is None else options.ttl
        tags = tuple(dict.fromkeys(options.tags))
        self._entries[key] = _Entry(
            value, self._clock() + lifetime if lifetime else None, tags
        )
        for tag in tags:
            self._by_tag.setdefault(tag, set()).add(key)
        self._schedule_cleanup()

    async def delete(self, key: str) -> bool:
        """Delete an entry and its tag references."""
        return self._remove(key)

    async def has(self, key: str) -> bool:
        """Check expiration without changing eviction order."""
        return self._get(key, refresh=False) is not None

    async def get_many(self, keys: Iterable[str]) -> dict[str, Any]:
        """Read existing entries in the requested key order."""
        return {
            key: entry.value for key in keys if (entry := self._get(key)) is not None
        }

    async def set_many(
        self,
        entries: Iterable[tuple[str, Any]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> None:
        """Store entries with shared options."""
        for key, value in entries:
            await self.set(key, value, options)

    async def delete_many(self, keys: Iterable[str]) -> int:
        """Delete entries and report how many existed."""
        return sum(self._remove(key) for key in keys)

    async def invalidate_tag(self, tag: str) -> None:
        """Delete all entries currently indexed by a tag."""
        for key in tuple(self._by_tag.get(tag, ())):
            self._remove(key)

    async def clear(self) -> None:
        """Empty the cache and its tag indexes."""
        self._entries.clear()
        self._by_tag.clear()

    async def close(self) -> None:
        """Release all retained entries."""
        if self._cleanup_timer is not None:
            self._cleanup_timer.cancel()
            self._cleanup_timer = None
        self._cleanup_interval = 0
        await self.clear()

    async def get_or_set(
        self,
        key: str,
        factory: Callable[[], Awaitable[T]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> T:
        """Populate the cache only when its key has no unexpired entry."""
        entry = self._get(key)
        if entry is not None:
            return entry.value
        value = await factory()
        await self.set(key, value, options)
        return value
