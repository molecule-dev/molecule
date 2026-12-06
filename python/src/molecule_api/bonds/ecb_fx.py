"""European Central Bank daily and historical EUR reference rates."""

import asyncio
import math
import os
from datetime import UTC, datetime
from hashlib import sha256
from xml.etree import ElementTree

from molecule_api.bonds.fx_snapshots import (
    FxSnapshotCache,
    SnapshotFxRates,
    as_utc,
    day_key,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.cache import CacheProvider
from molecule_api.fx_rates import FxDailyRates, FxRatesOptions

_DEFAULT_URL = "https://www.ecb.europa.eu/stats/eurofxref"


def parse_ecb_xml(xml: str) -> list[FxDailyRates]:
    """Return the dated ECB snapshots in newest-first order."""
    if "<!DOCTYPE" in xml:
        raise ValueError("ECB XML may not contain a document type declaration")
    try:
        envelope = ElementTree.fromstring(xml)
    except ElementTree.ParseError:
        raise ValueError("ECB returned invalid XML") from None
    snapshots = []
    for cube in envelope.findall(".//{*}Cube[@time]"):
        try:
            moment = datetime.strptime(cube.attrib["time"], "%Y-%m-%d").replace(
                tzinfo=UTC
            )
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

    def __init__(
        self,
        *,
        base_url: str = _DEFAULT_URL,
        daily_path: str = "eurofxref-daily.xml",
        historical_path: str = "eurofxref-hist-90d.xml",
        timeout: float = 10,
        cache_ttl_ms: int = 3_600_000,
        cache: CacheProvider | None = None,
    ) -> None:
        namespace = sha256(
            f"{base_url}|{daily_path}|{historical_path}".encode()
        ).hexdigest()
        super().__init__(
            FxSnapshotCache(f"molecule:fx-rates:ecb:{namespace}", cache_ttl_ms, cache)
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
            "GET", path, headers={"Accept": "application/xml"}, response_format="bytes"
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
                    f"ECB historical feed has no snapshot at or before {key} in its 90-day window"
                )
            for snapshot in history:
                await self.snapshots.set(day_key(snapshot["asOf"]), snapshot)
            return target
