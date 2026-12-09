"""Open Exchange Rates latest, dated, and supported-currency endpoints."""

import asyncio
import math
import os
from datetime import UTC, datetime
from hashlib import sha256
from time import monotonic

from molecule_api.bonds.fx_snapshots import FxSnapshotCache, SnapshotFxRates, day_key
from molecule_api.bonds.fx_snapshots import compute_rate as _compute_rate
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.cache import CacheProvider
from molecule_api.fx_rates import CurrencyCode, FxDailyRates, FxRatesOptions
from molecule_api.secrets import SecretDefinition

_DEFAULT_URL = "https://openexchangerates.org/api"
_CACHE_NAMESPACE = "molecule:fx-rates:openexchange"


def snapshot_from_body(body: object) -> FxDailyRates:
    """Normalize the upstream pivot and Unix publication timestamp."""
    if (
        not isinstance(body, dict)
        or not isinstance(body.get("base"), str)
        or not isinstance(body.get("rates"), dict)
    ):
        raise VendorError(
            "UPSTREAM_ERROR", "Open Exchange Rates returned an invalid snapshot."
        )
    try:
        timestamp = datetime.fromtimestamp(float(body["timestamp"]), UTC)
    except (KeyError, OSError, TypeError, ValueError, OverflowError):
        raise VendorError(
            "UPSTREAM_ERROR",
            "Open Exchange Rates returned an invalid snapshot timestamp.",
        ) from None
    pivot = body["base"]
    rates = {
        key: value
        for key, value in body["rates"].items()
        if type(value) in {int, float} and math.isfinite(value) and value > 0
    }
    rates[pivot] = 1
    return {"pivot": pivot, "asOf": timestamp, "rates": rates}


def compute_rate(
    snapshot: FxDailyRates, source: CurrencyCode, target: CurrencyCode
) -> float:
    """Calculate a cross-rate using an Open Exchange Rates snapshot."""
    return _compute_rate(snapshot, source, target, namespace="OpenExchange")


class OpenExchangeFxRates(SnapshotFxRates):
    """Fetch and cache market rates in the configured base currency."""

    provider_name = "OpenExchange"
    secret_definitions = (
        SecretDefinition(
            "OPENEXCHANGE_APP_ID",
            "Open Exchange Rates app ID — Sign up (free tier available) and copy your App ID.",
            help_url="https://openexchangerates.org/account/app-ids",
        ),
    )

    def __init__(
        self,
        app_id: str | None = None,
        *,
        base: CurrencyCode = "USD",
        base_url: str = _DEFAULT_URL,
        timeout: float = 10,
        cache_ttl_ms: int = 3_600_000,
        cache: CacheProvider | None = None,
    ) -> None:
        base_url = base_url.rstrip("/")
        namespace = _CACHE_NAMESPACE
        if base_url != _DEFAULT_URL or base != "USD":
            namespace = (
                f"{namespace}:{sha256(f'{base_url}|{base}'.encode()).hexdigest()}"
            )
        super().__init__(
            FxSnapshotCache(namespace, cache_ttl_ms, cache, pivot_field="base")
        )
        self._app_id = app_id
        self._base = base
        self._client = JsonHttpClient(base_url, timeout=timeout)
        self._lock = asyncio.Lock()
        self._currencies: tuple[float, list[CurrencyCode]] | None = None

    @classmethod
    def from_environment(cls) -> "OpenExchangeFxRates":
        """Use the standard app ID and optional Open Exchange Rates URL override."""
        return cls(base_url=os.getenv("OPENEXCHANGE_FX_BASE_URL") or _DEFAULT_URL)

    async def _get(self, path: str, params: dict[str, str] | None = None):
        app_id = (
            self._app_id
            if self._app_id is not None
            else os.getenv("OPENEXCHANGE_APP_ID")
        )
        if not app_id:
            raise VendorError(
                "MISSING_API_KEY",
                "OpenExchangeRates provider is missing app_id (set OPENEXCHANGE_APP_ID or pass config.appId)",
            )
        data = await self._client.get(path, {**(params or {}), "app_id": app_id})
        if not isinstance(data, dict) or data.get("error") is True:
            raise VendorError(
                "UPSTREAM_ERROR", "Open Exchange Rates rejected the request."
            )
        return data

    async def _resolve(self, options: FxRatesOptions | None) -> FxDailyRates:
        requested = (options or {}).get("asOf")
        key = day_key(requested) if requested is not None else "latest"
        async with self._lock:
            cached = await self.snapshots.get(key)
            if cached is not None and cached["pivot"] == self._base:
                return cached
            path = f"historical/{key}.json" if requested is not None else "latest.json"
            snapshot = snapshot_from_body(await self._get(path, {"base": self._base}))
            await self.snapshots.set(key, snapshot)
            if requested is None:
                await self.snapshots.set(day_key(snapshot["asOf"]), snapshot)
            return snapshot

    async def list_supported_currencies(self) -> list[CurrencyCode]:
        """Fetch the independent currencies catalogue and cache it for the provider TTL."""
        async with self._lock:
            if self._currencies and self._currencies[0] > monotonic():
                return self._currencies[1].copy()
            currencies = sorted(await self._get("currencies.json"))
            if self.snapshots.ttl:
                self._currencies = (monotonic() + self.snapshots.ttl, currencies)
            return currencies.copy()
