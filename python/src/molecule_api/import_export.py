"""App-scoped data import and export contracts."""

from collections.abc import AsyncIterable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore

BOND_TYPE = "import-export"
type FilterOperator = Literal[
    "eq", "neq", "gt", "gte", "lt", "lte", "in", "notIn", "between", "like"
]
type CsvSource = bytes | str | AsyncIterable[bytes]


class Filter(TypedDict):
    field: str
    operator: FilterOperator
    value: object


class OrderBy(TypedDict):
    field: str
    direction: Literal["asc", "desc"]


class ExportQuery(TypedDict, total=False):
    filters: Sequence[Filter]
    columns: Sequence[str]
    orderBy: Sequence[OrderBy]
    limit: int


class ImportError(TypedDict):
    row: int
    field: NotRequired[str]
    message: str


class ImportProgress(TypedDict):
    processed: int
    total: int
    percentage: int


@dataclass(frozen=True)
class ImportOptions:
    mapping: Mapping[str, str] = field(default_factory=dict)
    skip_duplicates: bool = False
    batch_size: int | None = None
    validate_row: Callable[[dict[str, object]], bool] | None = None
    on_progress: Callable[[ImportProgress], None] | None = None


class ImportResult(TypedDict):
    jobId: str
    totalRows: int
    importedRows: int
    skippedRows: int
    errors: list[ImportError]


class ImportJobStatus(TypedDict):
    jobId: str
    status: Literal["pending", "processing", "completed", "failed"]
    progress: NotRequired[ImportProgress]
    result: NotRequired[ImportResult]
    error: NotRequired[str]


@runtime_checkable
class ImportExportProvider(Protocol):
    async def import_csv(
        self, table: str, data: CsvSource, options: ImportOptions | None = None
    ) -> ImportResult: ...
    async def import_json(
        self, table: str, data: Sequence[object], options: ImportOptions | None = None
    ) -> ImportResult: ...
    async def export_csv(
        self, table: str, query: ExportQuery | None = None
    ) -> bytes: ...
    async def export_json(
        self, table: str, query: ExportQuery | None = None
    ) -> list[Mapping[str, object]]: ...
    async def export_excel(
        self, table: str, query: ExportQuery | None = None
    ) -> bytes: ...
    async def get_job_status(self, job_id: str) -> ImportJobStatus: ...


@runtime_checkable
class ImportExportStoreAware(Protocol):
    def set_default_store(self, store: DataStore) -> None: ...


class ImportExport:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: ImportExportProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> ImportExportProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, ImportExportProvider):
            raise TypeError(
                "The import-export bond must implement ImportExportProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def import_csv(
        self, table: str, data: CsvSource, options: ImportOptions | None = None
    ) -> ImportResult:
        return await self.get_provider().import_csv(table, data, options)

    async def import_json(
        self, table: str, data: Sequence[object], options: ImportOptions | None = None
    ) -> ImportResult:
        return await self.get_provider().import_json(table, data, options)

    async def export_csv(self, table: str, query: ExportQuery | None = None) -> bytes:
        return await self.get_provider().export_csv(table, query)

    async def export_json(
        self, table: str, query: ExportQuery | None = None
    ) -> list[Mapping[str, object]]:
        return await self.get_provider().export_json(table, query)

    async def export_excel(self, table: str, query: ExportQuery | None = None) -> bytes:
        return await self.get_provider().export_excel(table, query)

    async def get_job_status(self, job_id: str) -> ImportJobStatus:
        return await self.get_provider().get_job_status(job_id)
