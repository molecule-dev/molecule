"""Cache contracts and provider-independent cache-aside helpers."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Protocol, TypeVar, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.process_lifecycle import (
    LifecycleCheck,
    ProcessLifecycle,
    ShutdownHook,
)

T = TypeVar("T")


@dataclass(frozen=True)
class CacheOptions:
    """Optional lifetime in seconds and invalidation tags."""

    ttl: float | None = None
    tags: tuple[str, ...] = ()


DEFAULT_CACHE_OPTIONS = CacheOptions()


@runtime_checkable
class CacheProvider(Protocol):
    """Minimum cache operations implemented by each provider."""

    async def get(self, key: str) -> Any: ...
    async def set(
        self, key: str, value: Any, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None: ...
    async def delete(self, key: str) -> bool: ...
    async def has(self, key: str) -> bool: ...


@runtime_checkable
class CacheAware(Protocol):
    """An optional hook for a provider that can use the application's cache bond."""

    def set_default_cache(self, provider: CacheProvider) -> None: ...


@runtime_checkable
class CacheLifecycleAware(Protocol):
    """A remote cache that participates in startup and ordered shutdown."""

    def register_lifecycle(self, lifecycle: ProcessLifecycle) -> None: ...


def register_remote_cache_lifecycle(
    lifecycle: ProcessLifecycle,
    *,
    description: str,
    ping: Callable[[], Awaitable[None]],
    close: Callable[[], Awaitable[None]],
) -> None:
    """Wire a bounded noncritical probe and close the cache before the database."""
    lifecycle.register_readiness_check(
        LifecycleCheck(
            "cache", ping, timeout_ms=1000, critical=False, description=description
        )
    )
    lifecycle.register_shutdown_hook(
        ShutdownHook("cache", close, order=20, timeout_ms=5000)
    )


class Cache:
    """Delegate application cache calls to the current bond."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: CacheProvider) -> None:
        """Bond an active provider."""
        self.bonds.bond("cache", provider)

    def get_provider(self) -> CacheProvider:
        """Return the active cache provider."""
        return self.bonds.require("cache", as_type=CacheProvider)

    def has_provider(self) -> bool:
        """Report whether the application bonded a cache."""
        return self.bonds.is_bonded("cache")

    async def get(self, key: str) -> Any:
        """Retrieve a cached value."""
        return await self.get_provider().get(key)

    async def set(
        self, key: str, value: Any, options: CacheOptions = DEFAULT_CACHE_OPTIONS
    ) -> None:
        """Store a cached value."""
        await self.get_provider().set(key, value, options)

    async def delete(self, key: str) -> bool:
        """Delete a cached value."""
        return await self.get_provider().delete(key)

    async def has(self, key: str) -> bool:
        """Determine whether a cache entry exists."""
        return await self.get_provider().has(key)

    async def get_or_set(
        self,
        key: str,
        factory: Callable[[], Awaitable[T]],
        options: CacheOptions = DEFAULT_CACHE_OPTIONS,
    ) -> T:
        """Retrieve or populate an entry with the provider's cache-aside semantics."""
        provider = self.get_provider()
        native = getattr(provider, "get_or_set", None)
        if native is not None:
            return await native(key, factory, options)
        value = await provider.get(key)
        if value is not None or await provider.has(key):
            return value
        value = await factory()
        await provider.set(key, value, options)
        return value
