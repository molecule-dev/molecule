"""CoinMarketCap Pro cryptocurrency quotes, listings, and market statistics."""

import math
import os
import re
from datetime import UTC, datetime, timedelta
from typing import Any

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.crypto_prices import (
    CoinMarketRow,
    CoinMarketStats,
    CoinPricePoint,
    CoinPriceQuote,
    ListCoinsOptions,
)

DEFAULT_URL = "https://pro-api.coinmarketcap.com/v1"
MAX_LISTINGS = 5_000
RATE_LIMITED = "RATE_LIMITED"


class CoinMarketCapRateLimitedError(VendorError):
    """HTTP 429 and the optional delay recommended by CoinMarketCap."""

    def __init__(self, retry_after_seconds: int | None):
        super().__init__(
            RATE_LIMITED,
            "CoinMarketCap API rate limit exceeded (HTTP 429)",
            429,
            retry_after_seconds=retry_after_seconds,
        )


def _number(value: object) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value if math.isfinite(value) else None
    return None


def _date(value: object) -> datetime:
    if not isinstance(value, str):
        return datetime.now(UTC)
    try:
        parsed = datetime.fromisoformat(value)
        return (
            parsed.replace(tzinfo=UTC)
            if parsed.tzinfo is None
            else parsed.astimezone(UTC)
        )
    except (ValueError, OverflowError):
        raise VendorError(
            "UPSTREAM_ERROR", "CoinMarketCap returned an invalid timestamp."
        ) from None


def _quote(row: dict[str, Any], currency: str) -> dict[str, Any]:
    quotes = row.get("quote") or {}
    return quotes.get(currency.upper(), quotes.get(currency)) or {}


def _quote_details(
    row: dict[str, Any],
    quote: dict[str, Any],
    coin_id: str,
    currency: str,
    price: float,
) -> CoinPriceQuote:
    return {
        "id": coin_id,
        "vsCurrency": currency,
        "price": price,
        "change24h": _number(quote.get("percent_change_24h")),
        "asOf": _date(quote.get("last_updated") or row.get("last_updated")),
    }


def _first_row(data: dict[str, Any], coin_id: str) -> dict[str, Any] | None:
    entry = data.get(coin_id, data.get(coin_id.upper()))
    if isinstance(entry, list):
        entry = next(iter(entry), None)
    return entry if isinstance(entry, dict) else None


def _lookup(coin_id: str, currency: str) -> dict[str, str]:
    field = "id" if re.fullmatch(r"[0-9]+", coin_id.strip()) else "symbol"
    return {field: coin_id, "convert": currency.upper()}


class CoinMarketCapCryptoPrices:
    """Map numeric IDs and ticker results into the Molecule market data types."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str = DEFAULT_URL,
        timeout: float = 10,
    ) -> None:
        self._headers = {"X-CMC_PRO_API_KEY": api_key} if api_key else {}
        self._client = JsonHttpClient(base_url, timeout=timeout)

    @classmethod
    def from_environment(cls) -> "CoinMarketCapCryptoPrices":
        return cls(
            os.getenv("COINMARKETCAP_API_KEY"),
            base_url=os.getenv("COINMARKETCAP_BASE_URL") or DEFAULT_URL,
        )

    async def _get(self, path: str, query: dict[str, str]):
        try:
            return await self._client.get(
                f"cryptocurrency/{path}", query, headers=self._headers
            )
        except VendorError as error:
            if error.code == RATE_LIMITED:
                raise CoinMarketCapRateLimitedError(error.retry_after_seconds) from None
            raise

    async def _listings(self, start: int, limit: int, currency: str, order: str):
        return (
            await self._get(
                "listings/latest",
                {
                    "start": str(start),
                    "limit": str(limit),
                    "convert": currency.upper(),
                    "sort": "market_cap",
                    "sort_dir": order,
                },
            )
        )["data"]

    async def _latest(self, coin_id: str, currency: str):
        result = await self._get("quotes/latest", _lookup(coin_id, currency))
        row = _first_row(result["data"], coin_id)
        if row is None:
            raise VendorError(
                "UPSTREAM_ERROR", "CoinMarketCap returned no data for that coin."
            )
        quote = _quote(row, currency)
        price = _number(quote.get("price"))
        if price is None:
            raise VendorError("UPSTREAM_ERROR", "CoinMarketCap returned no price.")
        return row, quote, _quote_details(row, quote, coin_id, currency, price)

    async def list_coins(
        self, options: ListCoinsOptions | None = None
    ) -> list[CoinMarketRow]:
        options = options or {}
        currency = options.get("vsCurrency", "usd")
        limit = options.get("limit", 100)
        start = (options.get("page", 1) - 1) * limit + 1
        order = "asc" if options.get("order") == "market-cap-asc" else "desc"
        result: list[CoinMarketRow] = []
        for row in await self._listings(start, limit, currency, order):
            quote = _quote(row, currency)
            details = _quote_details(
                row, quote, str(row["id"]), currency, _number(quote.get("price")) or 0
            )
            result.append(
                {
                    **details,
                    "symbol": row["symbol"],
                    "name": row["name"],
                    "rank": row.get("cmc_rank"),
                }
            )
        return result

    async def get_price(self, coin_id: str, vs_currency: str = "usd") -> CoinPriceQuote:
        _, _, price = await self._latest(coin_id, vs_currency)
        return price

    async def get_historical(
        self, coin_id: str, days: int, vs_currency: str = "usd"
    ) -> list[CoinPricePoint]:
        end = datetime.now(UTC)
        start = end - timedelta(days=days)
        result = await self._get(
            "quotes/historical",
            {
                **_lookup(coin_id, vs_currency),
                "time_start": start.isoformat(timespec="milliseconds").replace(
                    "+00:00", "Z"
                ),
                "time_end": end.isoformat(timespec="milliseconds").replace(
                    "+00:00", "Z"
                ),
            },
        )
        row = _first_row(result["data"], coin_id)
        points: list[CoinPricePoint] = []
        for sample in row["quotes"] if row is not None else ():
            price = _number(_quote(sample, vs_currency).get("price"))
            if price is not None:
                points.append({"ts": _date(sample["timestamp"]), "price": price})
        return points

    async def list_supported_symbols(self) -> list[str]:
        result: list[str] = []
        while True:
            page = await self._listings(len(result) + 1, MAX_LISTINGS, "usd", "desc")
            result.extend(str(row["id"]) for row in page)
            if len(page) < MAX_LISTINGS:
                return result

    async def get_market_stats(
        self, coin_id: str, vs_currency: str = "usd"
    ) -> CoinMarketStats:
        row, quote, price = await self._latest(coin_id, vs_currency)
        return {
            **price,
            "marketCap": _number(quote.get("market_cap")),
            "volume24h": _number(quote.get("volume_24h")),
            "circulatingSupply": _number(row.get("circulating_supply")),
            "totalSupply": _number(row.get("total_supply")),
        }
