"""Shared equity quote, historical price, search, and fundamentals contracts."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

HistoricalRange = Literal["1d", "5d", "1m", "3m", "6m", "1y", "5y", "max"]


class EquityQuote(TypedDict):
    """A quote in the asset's native currency."""

    symbol: str
    price: float
    currency: str
    ts: datetime
    exchange: NotRequired[str]


class EquityHistoricalBar(TypedDict):
    """A historical close and its period start."""

    ts: datetime
    close: float


class EquityFundamentals(TypedDict):
    """A trailing snapshot with optional values supplied by the provider."""

    symbol: str
    marketCap: NotRequired[float]
    peRatio: NotRequired[float]
    eps: NotRequired[float]
    dividendYield: NotRequired[float]
    currency: NotRequired[str]


class EquitySymbolMatch(TypedDict):
    """A provider symbol search result."""

    symbol: str
    name: str
    exchange: NotRequired[str]
    currency: NotRequired[str]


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
