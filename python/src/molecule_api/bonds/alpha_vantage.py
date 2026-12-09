"""Alpha Vantage quotes, historical closes, market fundamentals, and symbol lookup."""

import math
import os
from datetime import UTC, date, datetime

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.config import parse_config_number
from molecule_api.equity_prices import (
    EquityFundamentals,
    EquityHistoricalBar,
    EquityQuote,
    EquitySymbolMatch,
    HistoricalRange,
)

_DEFAULT_URL = "https://www.alphavantage.co"
_EXCHANGES = ("NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "NYSE MKT", "OTC")
_RANGES = {
    "1d": ("60min", 8, "compact"),
    "5d": ("60min", 40, "compact"),
    "1m": (None, 22, "compact"),
    "3m": (None, 66, "compact"),
    "6m": (None, 132, "compact"),
    "1y": (None, 264, "full"),
    "5y": (None, 1320, "full"),
    "max": (None, None, "full"),
}


def _number(value: object) -> float | None:
    if not isinstance(value, str | float | int) or isinstance(value, bool) or value == "":
        return None
    try:
        number = parse_config_number(value) if isinstance(value, str) else float(value)
    except OverflowError:
        return None
    return number if number is not None and math.isfinite(number) else None


class AlphaVantageEquityPrices:
    """Use Alpha Vantage parameters and normalize data without exposing the API key."""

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
    def from_environment(cls) -> "AlphaVantageEquityPrices":
        """Resolve the configurable base URL and use the standard API key environment variable."""
        return cls(base_url=os.getenv("ALPHA_VANTAGE_BASE_URL") or _DEFAULT_URL)

    async def _query(self, operation: str, parameters: dict[str, str]):
        key = (
            self._api_key
            if self._api_key is not None
            else os.getenv("ALPHA_VANTAGE_API_KEY")
        )
        if not key:
            raise VendorError(
                "MISSING_API_KEY", "Set ALPHA_VANTAGE_API_KEY to use Alpha Vantage."
            )
        body = await self._client.get(
            "query", {"function": operation, **parameters, "apikey": key}
        )
        if not isinstance(body, dict):
            raise VendorError(
                "UPSTREAM_ERROR", "Alpha Vantage returned an invalid response."
            )
        notice = (
            body.get("Note")
            if body.get("Note") is not None
            else body.get("Information")
        )
        if (
            isinstance(notice, str)
            and "thank you for using alpha vantage" in notice.casefold()
        ):
            raise VendorError(
                "RATE_LIMITED", "Alpha Vantage rate limit reached. Try again shortly."
            )
        if isinstance(message := body.get("Error Message"), str) and message:
            raise VendorError("UPSTREAM_ERROR", "Alpha Vantage rejected the request.")
        return body

    async def get_quote(self, symbol: str) -> EquityQuote:
        """Return the latest USD quote and last trading day."""
        body = await self._query("GLOBAL_QUOTE", {"symbol": symbol})
        quote = body.get("Global Quote")
        price = _number(quote.get("05. price")) if isinstance(quote, dict) else None
        if price is None:
            raise VendorError(
                "UPSTREAM_ERROR", "Alpha Vantage returned a quote with no price."
            )
        trading_day = quote.get("07. latest trading day")
        try:
            timestamp = (
                datetime.combine(date.fromisoformat(trading_day), datetime.min.time(), UTC)
                if trading_day
                else datetime.now(UTC)
            )
        except (TypeError, ValueError):
            raise VendorError(
                "UPSTREAM_ERROR", "Alpha Vantage returned an invalid quote timestamp."
            ) from None
        return {
            "symbol": quote.get("01. symbol") or symbol,
            "price": price,
            "currency": "USD",
            "ts": timestamp,
        }

    async def get_historical(
        self, symbol: str, period: HistoricalRange
    ) -> list[EquityHistoricalBar]:
        """Choose daily or intraday history and return the most recent ordered closes."""
        try:
            interval, count, size = _RANGES[period]
        except KeyError:
            raise ValueError("Unsupported equity historical range") from None
        params = {"symbol": symbol, "outputsize": size}
        if interval:
            params["interval"] = interval
        operation = "TIME_SERIES_INTRADAY" if interval else "TIME_SERIES_DAILY"
        response = await self._query(operation, params)
        series = response.get(f"Time Series ({interval or 'Daily'})")
        bars: list[EquityHistoricalBar] = []
        if isinstance(series, dict):
            keys = sorted(series)
            for key in keys[-count:] if count is not None else keys:
                row = series[key]
                close = _number(row.get("4. close")) if isinstance(row, dict) else None
                if close is not None:
                    try:
                        moment = datetime.fromisoformat(key).replace(tzinfo=UTC)
                    except ValueError:
                        continue
                    bars.append({"ts": moment, "close": close})
        return bars

    async def get_fundamentals(self, symbol: str) -> EquityFundamentals:
        """Return available fundamentals, omitting Alpha Vantage's missing-value sentinels."""
        body = await self._query("OVERVIEW", {"symbol": symbol})
        result: EquityFundamentals = {"symbol": body.get("Symbol") or symbol}
        if (market_cap := _number(body.get("MarketCapitalization"))) is not None:
            result["marketCap"] = market_cap
        if (ratio := _number(body.get("PERatio"))) is not None:
            result["peRatio"] = ratio
        if (eps := _number(body.get("EPS"))) is not None:
            result["eps"] = eps
        if (dividend := _number(body.get("DividendYield"))) is not None:
            result["dividendYield"] = dividend
        if (currency := body.get("Currency")) and currency != "None":
            result["currency"] = currency
        return result

    async def search_symbol(self, query: str) -> list[EquitySymbolMatch]:
        """Map symbol matches with optional currency and region."""
        body = await self._query("SYMBOL_SEARCH", {"keywords": query})
        matches: list[EquitySymbolMatch] = []
        for item in body.get("bestMatches") or []:
            if (
                not isinstance(item, dict)
                or not item.get("1. symbol")
                or not item.get("2. name")
            ):
                continue
            match: EquitySymbolMatch = {
                "symbol": item["1. symbol"],
                "name": item["2. name"],
            }
            if item.get("4. region"):
                match["exchange"] = item["4. region"]
            if item.get("8. currency"):
                match["currency"] = item["8. currency"]
            matches.append(match)
        return matches

    async def list_supported_exchanges(self) -> list[str]:
        """Return the default US equity market catalogue without a network request."""
        return list(_EXCHANGES)
