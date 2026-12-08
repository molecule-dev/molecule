"""Polygon equity quotes, aggregates, reference data and fundamentals."""

import asyncio
import math
import os
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.equity_prices import (
    EquityFundamentals,
    EquityHistoricalBar,
    EquityQuote,
    EquitySymbolMatch,
    HistoricalRange,
)

_DEFAULT_URL = "https://api.polygon.io"
_RANGES = {
    "1d": (5, "minute", 1, 80),
    "5d": (30, "minute", 5, 80),
    "1m": (1, "day", 31, 22),
    "3m": (1, "day", 92, 66),
    "6m": (1, "day", 183, 132),
    "1y": (1, "day", 366, 264),
    "5y": (1, "week", 5 * 365, 264),
    "max": (1, "month", 50 * 365, None),
}


def _number(value: object) -> float | None:
    if type(value) not in {int, float}:
        return None
    try:
        number = float(value)
    except OverflowError:
        return None
    return number if math.isfinite(number) else None


class PolygonEquityPrices:
    """Use authenticated Polygon market data without exposing vendor keys or response text."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = _DEFAULT_URL,
        timeout: float = 10,
    ) -> None:
        self._api_key = api_key
        self._client = JsonHttpClient(base_url, timeout=timeout)

    @classmethod
    def from_environment(cls) -> "PolygonEquityPrices":
        """Resolve the configurable base URL and use the standard Polygon API key."""
        return cls(base_url=os.getenv("POLYGON_BASE_URL") or _DEFAULT_URL)

    async def _get(self, path: str, query: dict[str, str] | None = None):
        key = (
            self._api_key if self._api_key is not None else os.getenv("POLYGON_API_KEY")
        )
        if not key:
            raise VendorError("MISSING_API_KEY", "Set POLYGON_API_KEY to use Polygon.")
        body = await self._client.get(path, {**(query or {}), "apiKey": key})
        if not isinstance(body, dict):
            raise VendorError("UPSTREAM_ERROR", "Polygon returned an invalid response.")
        status = body.get("status")
        if isinstance(status, str) and status not in {"OK", "DELAYED"}:
            raise VendorError("UPSTREAM_ERROR", "Polygon rejected the request.")
        return body

    async def get_quote(self, symbol: str) -> EquityQuote:
        """Return the latest USD trade and normalize the nanosecond timestamp."""
        body = await self._get(f"v2/last/trade/{quote(symbol, safe='')}")
        data = body.get("results")
        price = _number(data.get("p")) if isinstance(data, dict) else None
        if price is None:
            raise VendorError(
                "UPSTREAM_ERROR", "Polygon returned a quote with no price."
            )
        observed = _number(data.get("t"))
        try:
            timestamp = (
                datetime.fromtimestamp(math.floor(observed / 1_000_000) / 1000, UTC)
                if observed is not None
                else datetime.now(UTC)
            )
        except (OverflowError, OSError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "Polygon returned an invalid quote timestamp."
            ) from None
        return {
            "symbol": body.get("ticker") or symbol,
            "price": price,
            "currency": "USD",
            "ts": timestamp,
        }

    async def get_historical(
        self, symbol: str, period: HistoricalRange
    ) -> list[EquityHistoricalBar]:
        """Return capped chronological closes from the appropriate aggregate window."""
        try:
            multiplier, window, days, count = _RANGES[period]
        except KeyError:
            raise ValueError("Unsupported equity historical range") from None
        end = datetime.now(UTC).date()
        start = end - timedelta(days=days)
        path = f"v2/aggs/ticker/{quote(symbol, safe='')}/range/{multiplier}/{window}/{start}/{end}"
        body = await self._get(
            path, {"adjusted": "true", "sort": "asc", "limit": "5000"}
        )
        rows = body.get("results") or []
        bars: list[EquityHistoricalBar] = []
        for item in rows[-count:] if count is not None else rows:
            if not isinstance(item, dict):
                continue
            close = _number(item.get("c"))
            moment = _number(item.get("t"))
            if close is None or moment is None:
                continue
            try:
                timestamp = datetime.fromtimestamp(moment / 1000, UTC)
            except (OverflowError, OSError, ValueError):
                continue
            bars.append({"ts": timestamp, "close": close})
        return sorted(bars, key=lambda bar: bar["ts"])

    async def search_symbol(self, query: str) -> list[EquitySymbolMatch]:
        """Search the active stock ticker reference catalogue."""
        body = await self._get(
            "v3/reference/tickers",
            {"search": query, "active": "true", "market": "stocks", "limit": "10"},
        )
        results: list[EquitySymbolMatch] = []
        for item in body.get("results") or []:
            if (
                not isinstance(item, dict)
                or not item.get("ticker")
                or not item.get("name")
            ):
                continue
            match: EquitySymbolMatch = {"symbol": item["ticker"], "name": item["name"]}
            if item.get("primary_exchange"):
                match["exchange"] = item["primary_exchange"]
            if isinstance(currency := item.get("currency_name"), str) and currency:
                match["currency"] = currency.upper()
            results.append(match)
        return results

    async def _latest_price(self, symbol: str) -> float | None:
        try:
            return (await self.get_quote(symbol))["price"]
        except VendorError:
            return None

    async def get_fundamentals(self, symbol: str) -> EquityFundamentals:
        """Combine reference and income statement data, deriving P/E when a quote is available."""
        details, financials, price = await asyncio.gather(
            self._get(f"v3/reference/tickers/{quote(symbol, safe='')}"),
            self._get("vX/reference/financials", {"ticker": symbol, "limit": "1"}),
            self._latest_price(symbol),
        )
        details = details.get("results") or {}
        result: EquityFundamentals = {"symbol": details.get("ticker") or symbol}
        if (cap := _number(details.get("market_cap"))) is not None:
            result["marketCap"] = cap
        if isinstance(currency := details.get("currency_name"), str) and currency:
            result["currency"] = currency.upper()
        statements = financials.get("results") or []
        if statements:
            income = (statements[0].get("financials") or {}).get(
                "income_statement"
            ) or {}
            diluted = (income.get("diluted_earnings_per_share") or {}).get("value")
            basic = (income.get("basic_earnings_per_share") or {}).get("value")
            if (eps := _number(diluted if diluted is not None else basic)) is not None:
                result["eps"] = eps
                if price is not None and eps:
                    result["peRatio"] = price / eps
        return result

    async def list_supported_exchanges(self) -> list[str]:
        """Return a sorted, deduplicated catalogue of stock exchanges."""
        body = await self._get("v3/reference/exchanges", {"asset_class": "stocks"})
        exchanges = set()
        for item in body.get("results") or []:
            if not isinstance(item, dict) or item.get("type") not in {None, "exchange"}:
                continue
            code = item.get("acronym") or item.get("mic") or item.get("operating_mic")
            if isinstance(code, str) and code:
                exchanges.add(code)
        return sorted(exchanges)
