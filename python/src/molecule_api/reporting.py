"""Aggregate, time-series, export, and scheduled-report provider contracts."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.database import Row

BOND_TYPE = "reporting"
type AggregateFunction = Literal["count", "sum", "avg", "min", "max", "countDistinct"]
type FilterOperator = Literal[
    "eq", "neq", "gt", "gte", "lt", "lte", "in", "notIn", "between", "like"
]
type SortDirection = Literal["asc", "desc"]
type TimeInterval = Literal["hour", "day", "week", "month", "year"]
type ExportFormat = Literal["csv", "json", "xlsx"]


Measure = TypedDict(
    "Measure",
    {"field": str, "function": AggregateFunction, "alias": NotRequired[str]},
)


class Filter(TypedDict):
    field: str
    operator: FilterOperator
    value: object


class OrderBy(TypedDict):
    field: str
    direction: SortDirection


class AggregateQuery(TypedDict):
    table: str
    measures: list[Measure]
    dimensions: NotRequired[list[str]]
    filters: NotRequired[list[Filter]]
    having: NotRequired[list[Filter]]
    orderBy: NotRequired[list[OrderBy]]
    limit: NotRequired[int]


class AggregateResult(TypedDict):
    rows: list[Row]
    total: int


class TimeSeriesQuery(TypedDict):
    table: str
    dateField: str
    interval: TimeInterval
    measures: list[Measure]
    filters: NotRequired[list[Filter]]
    startDate: NotRequired[datetime | str]
    endDate: NotRequired[datetime | str]


class TimeSeriesPoint(TypedDict):
    date: str
    values: dict[str, int | float]


class TimeSeriesResult(TypedDict):
    points: list[TimeSeriesPoint]
    interval: TimeInterval


type ReportQuery = AggregateQuery | TimeSeriesQuery


class ScheduledReport(TypedDict):
    name: str
    query: ReportQuery
    format: ExportFormat
    schedule: str
    recipients: NotRequired[list[str]]


@runtime_checkable
class ReportProvider(Protocol):
    async def aggregate(self, query: AggregateQuery) -> AggregateResult: ...
    async def time_series(self, query: TimeSeriesQuery) -> TimeSeriesResult: ...
    async def export(self, query: ReportQuery, format: ExportFormat) -> bytes: ...
    async def schedule(self, report: ScheduledReport) -> str: ...
    async def cancel_schedule(self, schedule_id: str) -> None: ...


class Reporting:
    """Access the reporting provider bonded to one application."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ReportProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> ReportProvider:
        return self.bonds.require(BOND_TYPE, as_type=ReportProvider)  # type: ignore[type-abstract]

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def aggregate(self, query: AggregateQuery) -> AggregateResult:
        return await self.get_provider().aggregate(query)

    async def time_series(self, query: TimeSeriesQuery) -> TimeSeriesResult:
        return await self.get_provider().time_series(query)

    async def export_report(self, query: ReportQuery, format: ExportFormat) -> bytes:
        return await self.get_provider().export(query, format)

    async def schedule_report(self, report: ScheduledReport) -> str:
        return await self.get_provider().schedule(report)

    async def cancel_schedule(self, schedule_id: str) -> None:
        await self.get_provider().cancel_schedule(schedule_id)
