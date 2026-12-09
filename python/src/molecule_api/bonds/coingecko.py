"""CoinGecko v3 prices through the public and authenticated Pro endpoints."""

import math
import os
from datetime import UTC, datetime
from urllib.parse import quote

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.crypto_prices import (
    CoinMarketRow,
    CoinMarketStats,
    CoinPricePoint,
    CoinPriceQuote,
    ListCoinsOptions,
)

PUBLIC_URL = "https://api.coingecko.com/api/v3"
PRO_URL = "https://pro-api.coingecko.com/api/v3"
RATE_LIMITED = "RATE_LIMITED"


class CoinGeckoRateLimitedError(VendorError):
    """HTTP 429 with the upstream's optional suggested retry interval."""

    def __init__(self, retry_after_seconds: int | None):
        super().__init__(
            RATE_LIMITED,
            "CoinGecko API rate limit exceeded (HTTP 429)",
            429,
            retry_after_seconds=retry_after_seconds,
        )


def _number(value: object) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value if math.isfinite(value) else None
    return None


def _required_number(value: object) -> float:
    result = _number(value)
    if result is None:
        raise VendorError("UPSTREAM_ERROR", "CoinGecko returned no price.")
    return result


def _iso_date(value: object) -> datetime:
    if not isinstance(value, str):
        return datetime.now(UTC)
    try:
        date = datetime.fromisoformat(value)
        return date.replace(tzinfo=UTC) if date.tzinfo is None else date.astimezone(UTC)
    except (ValueError, OverflowError):
        raise VendorError(
            "UPSTREAM_ERROR", "CoinGecko returned an invalid timestamp."
        ) from None


def _timestamp(seconds: float) -> datetime:
    try:
        return datetime.fromtimestamp(seconds, UTC)
    except (ValueError, OverflowError, OSError):
        raise VendorError(
            "UPSTREAM_ERROR", "CoinGecko returned an invalid timestamp."
        ) from None


class CoinGeckoCryptoPrices:
    """Quote, list, chart, and summarize coins using provider-specific IDs."""

    def __init__(
        self,
        api_key: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._headers = {"x-cg-pro-api-key": api_key} if api_key else {}
        self._client = JsonHttpClient(
            base_url or (PRO_URL if api_key else PUBLIC_URL), timeout=timeout
        )

    @classmethod
    def from_environment(cls) -> "CoinGeckoCryptoPrices":
        return cls(
            os.getenv("COINGECKO_API_KEY"), base_url=os.getenv("COINGECKO_BASE_URL")
        )

    async def _get(self, path: str, query: dict[str, str] | None = None):
        try:
            return await self._client.get(path, query or {}, headers=self._headers)
        except VendorError as error:
            if error.code == RATE_LIMITED:
                raise CoinGeckoRateLimitedError(error.retry_after_seconds) from None
            raise

    async def list_coins(
        self, options: ListCoinsOptions | None = None
    ) -> list[CoinMarketRow]:
        options = options or {}
        currency = options.get("vsCurrency", "usd")
        rows = await self._get(
            "coins/markets",
            {
                "vs_currency": currency,
                "order": "market_cap_asc"
                if options.get("order") == "market-cap-asc"
                else "market_cap_desc",
                "per_page": str(options.get("limit", 100)),
                "page": str(options.get("page", 1)),
                "sparkline": "false",
                "price_change_percentage": "24h",
            },
        )
        return [
            {
                "id": row["id"],
                "symbol": row["symbol"],
                "name": row["name"],
                "vsCurrency": currency,
                "price": _required_number(row.get("current_price")),
                "rank": row.get("market_cap_rank"),
                "change24h": _number(row.get("price_change_percentage_24h")),
                "asOf": _iso_date(row.get("last_updated")),
            }
            for row in rows
        ]

    async def get_price(self, coin_id: str, vs_currency: str = "usd") -> CoinPriceQuote:
        body = await self._get(
            "simple/price",
            {
                "ids": coin_id,
                "vs_currencies": vs_currency,
                "include_24hr_change": "true",
                "include_last_updated_at": "true",
            },
        )
        entry = body.get(coin_id) or {}
        updated = _number(entry.get("last_updated_at"))
        return {
            "id": coin_id,
            "vsCurrency": vs_currency,
            "price": _required_number(entry.get(vs_currency)),
            "change24h": _number(entry.get(f"{vs_currency}_24h_change")),
            "asOf": _timestamp(updated) if updated is not None else datetime.now(UTC),
        }

    async def get_historical(
        self, coin_id: str, days: int, vs_currency: str = "usd"
    ) -> list[CoinPricePoint]:
        body = await self._get(
            f"coins/{quote(coin_id, safe='')}/market_chart",
            {"vs_currency": vs_currency, "days": str(days)},
        )
        return [
            {"ts": _timestamp(ms / 1000), "price": _required_number(price)}
            for ms, price in body["prices"]
        ]

    async def list_supported_symbols(self) -> list[str]:
        return [row["id"] for row in await self._get("coins/list")]

    async def get_market_stats(
        self, coin_id: str, vs_currency: str = "usd"
    ) -> CoinMarketStats:
        body = await self._get(
            f"coins/{quote(coin_id, safe='')}",
            {
                "localization": "false",
                "tickers": "false",
                "market_data": "true",
                "community_data": "false",
                "developer_data": "false",
                "sparkline": "false",
            },
        )
        market = body.get("market_data") or {}
        return {
            "id": coin_id,
            "vsCurrency": vs_currency,
            "price": _required_number(
                (market.get("current_price") or {}).get(vs_currency)
            ),
            "marketCap": _number((market.get("market_cap") or {}).get(vs_currency)),
            "volume24h": _number((market.get("total_volume") or {}).get(vs_currency)),
            "circulatingSupply": _number(market.get("circulating_supply")),
            "totalSupply": _number(market.get("total_supply")),
            "change24h": _number(market.get("price_change_percentage_24h")),
            "asOf": _iso_date(market.get("last_updated") or body.get("last_updated")),
        }
