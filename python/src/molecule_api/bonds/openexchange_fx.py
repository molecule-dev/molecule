"""Open Exchange Rates latest, dated, and supported-currency endpoints."""

import asyncio
import math
import os
from datetime import UTC, datetime
from hashlib import sha256
from time import monotonic

from molecule_api.bonds.fx_snapshots import FxSnapshotCache, SnapshotFxRates, day_key
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.cache import CacheProvider
from molecule_api.fx_rates import CurrencyCode, FxDailyRates, FxRatesOptions

_DEFAULT_URL = "https://openexchangerates.org/api"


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


class OpenExchangeFxRates(SnapshotFxRates):
    """Fetch and cache market rates in the configured base currency."""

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
        namespace = sha256(f"{base_url}|{base}".encode()).hexdigest()
        super().__init__(
            FxSnapshotCache(
                f"molecule:fx-rates:openexchange:{namespace}", cache_ttl_ms, cache
            )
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
                "MISSING_API_KEY", "Set OPENEXCHANGE_APP_ID to use Open Exchange Rates."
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
            if (cached := await self.snapshots.get(key)) is not None:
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
