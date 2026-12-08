"""Shared pivot-rate calculations and snapshot caching for FX providers."""

import math
from abc import ABC, abstractmethod
from datetime import UTC, datetime
from time import monotonic

from molecule_api.cache import CacheOptions, CacheProvider
from molecule_api.fx_rates import CurrencyCode, FxDailyRates, FxRatesOptions


def as_utc(moment: datetime) -> datetime:
    """Treat timezone-free datetime inputs as UTC and normalize aware inputs."""
    return (
        moment.replace(tzinfo=UTC) if moment.tzinfo is None else moment.astimezone(UTC)
    )


def day_key(moment: datetime) -> str:
    """Format the UTC calendar date for use in historical feeds."""
    return as_utc(moment).date().isoformat()


def compute_rate(
    snapshot: FxDailyRates,
    source: CurrencyCode,
    target: CurrencyCode,
    *,
    namespace: str = "FX",
) -> float:
    """Convert two quoted rates with the same pivot into a cross-rate."""
    if source == target:
        return 1
    rates = snapshot["rates"]
    for code, role in ((source, "source"), (target, "target")):
        if code not in rates:
            raise ValueError(
                f"{namespace} snapshot does not include {role} currency: {code}"
            )
    return rates[target] / rates[source]


class FxSnapshotCache:
    """Use a per-provider TTL cache backed by an optional shared cache bond."""

    def __init__(
        self,
        namespace: str,
        ttl_ms: int,
        cache: CacheProvider | None,
        *,
        default_pivot: CurrencyCode | None = None,
        pivot_field: str = "pivot",
    ) -> None:
        if ttl_ms < 0:
            raise ValueError("An FX cache TTL cannot be negative")
        self.namespace = namespace
        self.ttl = ttl_ms / 1000
        self.cache = cache
        self.default_pivot = default_pivot
        self.pivot_field = pivot_field
        self._local: dict[str, tuple[float, FxDailyRates]] = {}

    def _remember(self, key: str, snapshot: FxDailyRates) -> None:
        if self.ttl:
            now = monotonic()
            expired = [
                name for name, (expiry, _) in self._local.items() if expiry <= now
            ]
            for name in expired:
                del self._local[name]
            self._local[key] = (now + self.ttl, snapshot)

    async def get(self, key: str) -> FxDailyRates | None:
        """Read an unexpired snapshot and restore its timestamp after deserialization."""
        cached = self._local.get(key)
        if cached is not None and cached[0] > monotonic():
            return cached[1]
        if self.cache is None:
            return None
        try:
            body = await self.cache.get(f"{self.namespace}:{key}")
            if not isinstance(body, dict):
                return None
            rates = body["rates"]
            moment = body["asOf"]
            pivot = body.get(self.pivot_field, body.get("pivot", self.default_pivot))
            if not isinstance(pivot, str) or not isinstance(rates, dict):
                return None
            snapshot: FxDailyRates = {
                "pivot": pivot,
                "asOf": as_utc(datetime.fromisoformat(moment)),
                "rates": rates,
            }
        except Exception:  # noqa: BLE001 - a cache outage or stale entry can fall back to the feed
            return None
        self._remember(key, snapshot)
        return snapshot

    async def set(self, key: str, snapshot: FxDailyRates) -> None:
        """Populate the internal cache and, if bonded, write through to the shared cache."""
        self._remember(key, snapshot)
        if self.cache is not None:
            try:
                body = {
                    "asOf": snapshot["asOf"].isoformat(),
                    "rates": snapshot["rates"],
                    self.pivot_field: snapshot["pivot"],
                }
                await self.cache.set(
                    f"{self.namespace}:{key}",
                    body,
                    CacheOptions(ttl=max(1, int(self.ttl))),
                )
            except Exception:  # noqa: BLE001 - a failed cache write must preserve the successful rate lookup
                return


class SnapshotFxRates(ABC):
    """Implement common FX operations over a provider's dated snapshots."""

    provider_name = "FX"

    def __init__(self, snapshots: FxSnapshotCache) -> None:
        self.snapshots = snapshots

    def set_default_cache(self, provider: CacheProvider) -> None:
        """Use the bonded cache when the provider has no explicitly supplied cache."""
        if self.snapshots.cache is None:
            self.snapshots.cache = provider

    @abstractmethod
    async def _resolve(self, options: FxRatesOptions | None) -> FxDailyRates: ...

    async def get_daily_rates(
        self, options: FxRatesOptions | None = None
    ) -> FxDailyRates:
        """Return the provider's daily rates without exposing its cached state to mutation."""
        snapshot = await self._resolve(options)
        return {**snapshot, "rates": snapshot["rates"].copy()}

    async def get_rate(
        self,
        source: CurrencyCode,
        target: CurrencyCode,
        options: FxRatesOptions | None = None,
    ) -> float:
        """Read the source and target rates for a historical or latest snapshot."""
        return compute_rate(
            await self._resolve(options), source, target, namespace=self.provider_name
        )

    async def convert(
        self,
        amount_minor: int,
        source: CurrencyCode,
        target: CurrencyCode,
        options: FxRatesOptions | None = None,
    ) -> int:
        """Apply the cross-rate and round to the nearest minor unit."""
        converted = amount_minor * await self.get_rate(source, target, options)
        lower = math.floor(converted)
        return lower + (converted - lower >= 0.5)

    async def list_supported_currencies(self) -> list[CurrencyCode]:
        """List the currency codes in the latest snapshot."""
        return sorted((await self._resolve(None))["rates"])
