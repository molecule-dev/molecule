"""Shared equity quote, historical price, search, and fundamentals contracts."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "equity-prices"
type EquitySymbol = str
type ExchangeCode = str
type CurrencyCode = str
type EquityHistoricalRange = Literal["1d", "5d", "1m", "3m", "6m", "1y", "5y", "max"]
HistoricalRange = EquityHistoricalRange


class EquityQuote(TypedDict):
    """A quote in the asset's native currency."""

    symbol: EquitySymbol
    price: float
    currency: CurrencyCode
    ts: datetime
    exchange: NotRequired[ExchangeCode]


class EquityHistoricalBar(TypedDict):
    """A historical close and its period start."""

    ts: datetime
    close: float


class EquityFundamentals(TypedDict):
    """A trailing snapshot with optional values supplied by the provider."""

    symbol: EquitySymbol
    marketCap: NotRequired[float]
    peRatio: NotRequired[float]
    eps: NotRequired[float]
    dividendYield: NotRequired[float]
    currency: NotRequired[CurrencyCode]


class EquitySymbolMatch(TypedDict):
    """A provider symbol search result."""

    symbol: EquitySymbol
    name: str
    exchange: NotRequired[ExchangeCode]
    currency: NotRequired[CurrencyCode]


@runtime_checkable
class EquityPricesProvider(Protocol):
    """Operations available across equity market data providers."""

    async def get_quote(self, symbol: str) -> EquityQuote: ...
    async def get_historical(
        self, symbol: str, period: HistoricalRange
    ) -> list[EquityHistoricalBar]: ...
    async def get_fundamentals(self, symbol: str) -> EquityFundamentals: ...
    async def search_symbol(self, query: str) -> list[EquitySymbolMatch]: ...
    async def list_supported_exchanges(self) -> list[str]: ...


class EquityPrices:
    """Resolve equity quote and history operations through the current application's registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: EquityPricesProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> EquityPricesProvider:
        return self.bonds.require(BOND_TYPE, as_type=EquityPricesProvider)

    async def get_quote(self, symbol: str) -> EquityQuote:
        return await self.get_provider().get_quote(symbol)

    async def get_historical(
        self, symbol: str, period: HistoricalRange
    ) -> list[EquityHistoricalBar]:
        return await self.get_provider().get_historical(symbol, period)

    async def get_fundamentals(self, symbol: str) -> EquityFundamentals:
        return await self.get_provider().get_fundamentals(symbol)

    async def search_symbol(self, query: str) -> list[EquitySymbolMatch]:
        return await self.get_provider().search_symbol(query)

    async def list_supported_exchanges(self) -> list[str]:
        return await self.get_provider().list_supported_exchanges()
