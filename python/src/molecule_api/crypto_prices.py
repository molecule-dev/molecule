"""Provider contract and shared market data types for cryptocurrency prices."""

from datetime import datetime
from typing import Literal, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "crypto-prices"
type CoinId = str
type CoinSymbol = str
type CoinMarketRowName = str
type HistoricalDays = int
type VsCurrency = str


class CoinPriceQuote(TypedDict):
    id: CoinId
    vsCurrency: VsCurrency
    price: float
    change24h: float | None
    asOf: datetime


class CoinMarketRow(CoinPriceQuote):
    symbol: CoinSymbol
    name: CoinMarketRowName
    rank: int | None


class CoinPricePoint(TypedDict):
    ts: datetime
    price: float


class CoinMarketStats(CoinPriceQuote):
    marketCap: float | None
    volume24h: float | None
    circulatingSupply: float | None
    totalSupply: float | None


class ListCoinsOptions(TypedDict, total=False):
    vsCurrency: VsCurrency
    limit: int
    page: int
    order: Literal["market-cap-desc", "market-cap-asc"]


@runtime_checkable
class CryptoPricesProvider(Protocol):
    async def list_coins(
        self, options: ListCoinsOptions | None = None
    ) -> list[CoinMarketRow]: ...
    async def get_price(
        self, coin_id: CoinId, vs_currency: VsCurrency = "usd"
    ) -> CoinPriceQuote: ...
    async def get_historical(
        self, coin_id: CoinId, days: HistoricalDays, vs_currency: VsCurrency = "usd"
    ) -> list[CoinPricePoint]: ...
    async def list_supported_symbols(self) -> list[CoinId]: ...
    async def get_market_stats(
        self, coin_id: CoinId, vs_currency: VsCurrency = "usd"
    ) -> CoinMarketStats: ...


class CryptoPrices:
    """Delegate market data calls through the current application's registry."""

    def __init__(self, registry: BondRegistry) -> None:
        self._registry = registry

    def set_provider(self, provider: CryptoPricesProvider) -> None:
        self._registry.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self._registry.is_bonded(BOND_TYPE)

    def get_provider(self) -> CryptoPricesProvider:
        return self._registry.require(BOND_TYPE, as_type=CryptoPricesProvider)

    async def list_coins(
        self, options: ListCoinsOptions | None = None
    ) -> list[CoinMarketRow]:
        return await self.get_provider().list_coins(options)

    async def get_price(
        self, coin_id: CoinId, vs_currency: VsCurrency = "usd"
    ) -> CoinPriceQuote:
        return await self.get_provider().get_price(coin_id, vs_currency)

    async def get_historical(
        self, coin_id: CoinId, days: HistoricalDays, vs_currency: VsCurrency = "usd"
    ) -> list[CoinPricePoint]:
        return await self.get_provider().get_historical(coin_id, days, vs_currency)

    async def list_supported_symbols(self) -> list[CoinId]:
        return await self.get_provider().list_supported_symbols()

    async def get_market_stats(
        self, coin_id: CoinId, vs_currency: VsCurrency = "usd"
    ) -> CoinMarketStats:
        return await self.get_provider().get_market_stats(coin_id, vs_currency)
