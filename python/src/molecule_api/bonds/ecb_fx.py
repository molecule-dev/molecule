"""European Central Bank daily and historical EUR reference rates."""

import asyncio
import math
import os
import re
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from xml.etree import ElementTree

from molecule_api.bonds.fx_snapshots import (
    FxSnapshotCache,
    SnapshotFxRates,
    as_utc,
    day_key,
)
from molecule_api.bonds.fx_snapshots import (
    compute_rate as _compute_rate,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.cache import CacheProvider
from molecule_api.fx_rates import CurrencyCode, FxDailyRates, FxRatesOptions

_DEFAULT_URL = "https://www.ecb.europa.eu/stats/eurofxref"
_DEFAULT_DAILY = "eurofxref-daily.xml"
_DEFAULT_HISTORY = "eurofxref-hist-90d.xml"
_CACHE_NAMESPACE = "molecule:fx-rates:ecb"
_PUBLICATION_DATE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})")


def compute_rate(
    snapshot: FxDailyRates, source: CurrencyCode, target: CurrencyCode
) -> float:
    """Calculate a cross-rate using an ECB reference snapshot."""
    return _compute_rate(snapshot, source, target, namespace="ECB")


def parse_ecb_xml(xml: str) -> list[FxDailyRates]:
    """Return the dated ECB snapshots in newest-first order."""
    if "<!DOCTYPE" in xml:
        raise ValueError("ECB XML may not contain a document type declaration")
    try:
        envelope = ElementTree.fromstring(xml)
    except ElementTree.ParseError:
        raise ValueError("ECB returned invalid XML") from None
    snapshots = []
    cubes = (
        envelope.findall("./{*}Cube/{*}Cube")
        if envelope.tag.rsplit("}", 1)[-1] == "Envelope"
        else []
    )
    for cube in cubes:
        match = _PUBLICATION_DATE.fullmatch(cube.get("time", ""))
        if not match:
            raise ValueError("ECB returned an invalid publication date")
        year, month, day = map(int, match.groups())
        try:
            if not 1 <= day <= 31:
                raise ValueError("Date is out of range")
            moment = datetime(year, month, 1, tzinfo=UTC) + timedelta(days=day - 1)
        except ValueError:
            raise ValueError("ECB returned an invalid publication date") from None
        rates = {"EUR": 1.0}
        for node in cube.findall("{*}Cube"):
            currency = node.get("currency")
            try:
                rate = float(node.get("rate", ""))
            except ValueError:
                continue
            if currency and currency != "EUR" and math.isfinite(rate) and rate > 0:
                rates[currency] = rate
        snapshot: FxDailyRates = {"pivot": "EUR", "asOf": moment, "rates": rates}
        snapshots.append(snapshot)
    if not snapshots:
        raise ValueError("ECB XML did not contain any dated snapshots")
    return sorted(snapshots, key=lambda snapshot: snapshot["asOf"], reverse=True)


class EcbFxRates(SnapshotFxRates):
    """Read the keyless daily and 90-day feeds with weekend and holiday fallback."""

    provider_name = "ECB"

    def __init__(
        self,
        *,
        base_url: str = _DEFAULT_URL,
        daily_path: str = _DEFAULT_DAILY,
        historical_path: str = _DEFAULT_HISTORY,
        timeout: float = 10,
        cache_ttl_ms: int = 3_600_000,
        cache: CacheProvider | None = None,
    ) -> None:
        base_url = base_url.rstrip("/")
        namespace = _CACHE_NAMESPACE
        if (base_url, daily_path, historical_path) != (
            _DEFAULT_URL,
            _DEFAULT_DAILY,
            _DEFAULT_HISTORY,
        ):
            source = f"{base_url}|{daily_path}|{historical_path}".encode()
            namespace = f"{namespace}:{sha256(source).hexdigest()}"
        super().__init__(
            FxSnapshotCache(namespace, cache_ttl_ms, cache, default_pivot="EUR")
        )
        self._client = JsonHttpClient(base_url, timeout=timeout)
        self._daily = daily_path
        self._historical = historical_path
        self._lock = asyncio.Lock()

    @classmethod
    def from_environment(cls) -> "EcbFxRates":
        """Allow the ECB base URL to point at a mirror or test service."""
        return cls(base_url=os.getenv("ECB_FX_BASE_URL") or _DEFAULT_URL)

    async def _fetch(self, path: str) -> list[FxDailyRates]:
        _, body = await self._client.request(
            "GET",
            path,
            headers={"Accept": "application/xml, text/xml"},
            response_format="bytes",
        )
        try:
            return parse_ecb_xml(body.decode("utf-8-sig"))
        except (UnicodeError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "ECB returned an invalid reference-rate feed."
            ) from None

    async def _latest(self) -> FxDailyRates:
        if (cached := await self.snapshots.get("latest")) is not None:
            return cached
        snapshot = (await self._fetch(self._daily))[0]
        await self.snapshots.set("latest", snapshot)
        await self.snapshots.set(day_key(snapshot["asOf"]), snapshot)
        return snapshot

    async def _resolve(self, options: FxRatesOptions | None) -> FxDailyRates:
        requested = (options or {}).get("asOf")
        async with self._lock:
            latest = await self._latest()
            if requested is None or day_key(requested) == day_key(latest["asOf"]):
                return latest
            key = day_key(requested)
            if (cached := await self.snapshots.get(key)) is not None:
                return cached
            history = await self._fetch(self._historical)
            target = next(
                (
                    snapshot
                    for snapshot in history
                    if snapshot["asOf"] <= as_utc(requested)
                ),
                None,
            )
            if target is None:
                raise ValueError(
                    f"ECB historical feed has no snapshot at or before {key} (90-day window only)"
                )
            for snapshot in history:
                await self.snapshots.set(day_key(snapshot["asOf"]), snapshot)
            return target
