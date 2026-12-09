"""Foreign-exchange snapshots, provider operations, and bond accessors."""

from datetime import datetime
from typing import Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "fx-rates"
type CurrencyCode = str
FxRate = TypedDict(
    "FxRate",
    {"from": CurrencyCode, "to": CurrencyCode, "rate": float, "asOf": datetime},
)


class FxDailyRates(TypedDict):
    """A daily snapshot of reference rates per unit of the pivot currency."""

    pivot: CurrencyCode
    asOf: datetime
    rates: dict[CurrencyCode, float]


class FxRatesOptions(TypedDict, total=False):
    """Select a historical snapshot with its timestamp."""

    asOf: datetime


@runtime_checkable
class FxRatesProvider(Protocol):
    """Conversion and snapshot operations implemented by each FX-rate bond."""

    async def get_rate(
        self,
        source: CurrencyCode,
        target: CurrencyCode,
        options: FxRatesOptions | None = None,
    ) -> float: ...
    async def get_daily_rates(
        self, options: FxRatesOptions | None = None
    ) -> FxDailyRates: ...
    async def convert(
        self,
        amount_minor: int,
        source: CurrencyCode,
        target: CurrencyCode,
        options: FxRatesOptions | None = None,
    ) -> int: ...
    async def list_supported_currencies(self) -> list[CurrencyCode]: ...


class FxRates:
    """Delegate exchange-rate lookups through the active application's registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: FxRatesProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> FxRatesProvider:
        return self.bonds.require(BOND_TYPE, as_type=FxRatesProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def get_rate(
        self,
        source: CurrencyCode,
        target: CurrencyCode,
        options: FxRatesOptions | None = None,
    ) -> float:
        return await self.get_provider().get_rate(source, target, options)

    async def get_daily_rates(
        self, options: FxRatesOptions | None = None
    ) -> FxDailyRates:
        return await self.get_provider().get_daily_rates(options)

    async def convert(
        self,
        amount_minor: int,
        source: CurrencyCode,
        target: CurrencyCode,
        options: FxRatesOptions | None = None,
    ) -> int:
        return await self.get_provider().convert(amount_minor, source, target, options)

    async def list_supported_currencies(self) -> list[CurrencyCode]:
        return await self.get_provider().list_supported_currencies()
