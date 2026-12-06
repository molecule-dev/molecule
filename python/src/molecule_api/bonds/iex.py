"""IEX Cloud equity prices using its documented request and response contract."""

import asyncio
import math
import os
from datetime import UTC, datetime
from urllib.parse import quote

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.equity_prices import (
    EquityFundamentals,
    EquityHistoricalBar,
    EquityQuote,
    EquitySymbolMatch,
    HistoricalRange,
)

_EXCHANGES = ("NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "IEX", "OTC")


def _number(value: object) -> float | None:
    return value if type(value) in (int, float) and math.isfinite(value) else None


class IexEquityPrices:
    """Map IEX Cloud quote, chart, search, and stats replies to Molecule types."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = "https://cloud.iexapis.com/stable",
        timeout: float = 10,
    ) -> None:
        self._api_key = api_key
        self._client = JsonHttpClient(
            base_url, timeout=timeout, rate_limits=frozenset({402})
        )

    async def _get(self, path: str):
        key = self._api_key if self._api_key is not None else os.getenv("IEX_API_KEY")
        if not key:
            raise VendorError(
                "MISSING_API_KEY", "Set IEX_API_KEY or configure an IEX Cloud API key."
            )
        return await self._client.get(path, {"token": key})

    @staticmethod
    def _stock(symbol: str, endpoint: str) -> str:
        return f"stock/{quote(symbol, safe='')}/{endpoint}"

    async def get_quote(self, symbol: str) -> EquityQuote:
        """Get the latest traded price, falling back to the last close."""
        body = await self._get(self._stock(symbol, "quote"))
        if not isinstance(body, dict):
            raise VendorError("UPSTREAM_ERROR", "IEX Cloud returned an invalid quote.")
        latest = body.get("latestPrice")
        price = _number(latest if type(latest) in (int, float) else body.get("close"))
        if price is None:
            raise VendorError(
                "UPSTREAM_ERROR", "IEX Cloud returned a quote with no price."
            )
        timestamp = _number(body.get("latestUpdate"))
        try:
            observed = (
                datetime.fromtimestamp(timestamp / 1000, UTC)
                if timestamp is not None
                else datetime.now(UTC)
            )
        except (ValueError, OverflowError, OSError):
            raise VendorError(
                "UPSTREAM_ERROR", "IEX Cloud returned an invalid quote timestamp."
            ) from None
        quote_data: EquityQuote = {
            "symbol": body.get("symbol") or symbol,
            "price": price,
            "currency": body.get("currency") or "USD",
            "ts": observed,
        }
        if body.get("primaryExchange"):
            quote_data["exchange"] = body["primaryExchange"]
        return quote_data

    async def get_historical(
        self, symbol: str, period: HistoricalRange
    ) -> list[EquityHistoricalBar]:
        """Get dated close bars and discard incomplete entries."""
        if period not in {"1d", "5d", "1m", "3m", "6m", "1y", "5y", "max"}:
            raise ValueError("Unsupported equity historical range")
        body = await self._get(self._stock(symbol, f"chart/{period}"))
        bars: list[EquityHistoricalBar] = []
        for row in body if isinstance(body, list) else ():
            close = _number(row.get("close")) if isinstance(row, dict) else None
            if close is None or not row.get("date"):
                continue
            try:
                observed = datetime.fromisoformat(
                    f"{row['date']}T{row.get('minute') or '00:00'}:00+00:00"
                )
            except ValueError:
                # The upstream contract omits bars without a usable date.
                continue
            bars.append({"ts": observed, "close": close})
        return sorted(bars, key=lambda bar: bar["ts"])

    async def search_symbol(self, query: str) -> list[EquitySymbolMatch]:
        """Find complete symbol and name matches and preserve optional metadata."""
        body = await self._get(f"search/{quote(query, safe='')}")
        results: list[EquitySymbolMatch] = []
        for row in body if isinstance(body, list) else ():
            if (
                not isinstance(row, dict)
                or not row.get("symbol")
                or not row.get("securityName")
            ):
                continue
            match: EquitySymbolMatch = {
                "symbol": row["symbol"],
                "name": row["securityName"],
            }
            if row.get("exchange"):
                match["exchange"] = row["exchange"]
            if row.get("currency"):
                match["currency"] = row["currency"]
            results.append(match)
        return results

    async def get_fundamentals(self, symbol: str) -> EquityFundamentals:
        """Join company and stats payloads and convert dividend percentage to fraction."""
        company, stats = await asyncio.gather(
            self._get(self._stock(symbol, "company")),
            self._get(self._stock(symbol, "stats")),
        )
        if not isinstance(company, dict) or not isinstance(stats, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "IEX Cloud returned invalid fundamentals."
            )
        result: EquityFundamentals = {"symbol": company.get("symbol") or symbol}
        market_cap = _number(stats.get("marketcap"))
        if market_cap is not None:
            result["marketCap"] = market_cap
        ratio = _number(stats.get("peRatio"))
        if ratio is not None:
            result["peRatio"] = ratio
        eps = _number(stats.get("ttmEPS"))
        if eps is not None:
            result["eps"] = eps
        dividend = _number(stats.get("dividendYield"))
        if dividend is not None:
            result["dividendYield"] = dividend / 100
        return result

    async def list_supported_exchanges(self) -> list[str]:
        """Return the supported IEX Cloud equity-exchange identifiers."""
        return list(_EXCHANGES)
