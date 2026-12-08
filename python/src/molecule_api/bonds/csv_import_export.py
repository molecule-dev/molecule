"""CSV and JSON imports with per-row outcomes and portable SQL exports."""

from asyncio import CancelledError
from codecs import getincrementaldecoder
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from copy import deepcopy
from io import StringIO
from math import floor
from sqlite3 import SQLITE_CONSTRAINT_PRIMARYKEY, SQLITE_CONSTRAINT_UNIQUE
from uuid import uuid4

from molecule_api.bonds.csv_format import (
    format_csv,
    format_excel,
    parse_csv,
    validate_delimiter,
)
from molecule_api.database import DataStore, identifier
from molecule_api.import_export import (
    CsvSource,
    ExportQuery,
    Filter,
    FilterOperator,
    ImportError,
    ImportJobStatus,
    ImportOptions,
    ImportProgress,
    ImportResult,
)

_COMPARE: dict[FilterOperator, str] = {
    "eq": "=",
    "neq": "<>",
    "gt": ">",
    "gte": ">=",
    "lt": "<",
    "lte": "<=",
    "like": "LIKE",
}


def _filter(filter: Filter, parameters: list[object]) -> str:
    field, operation, value = (
        identifier(filter["field"]),
        filter["operator"],
        filter["value"],
    )
    if value is None and operation in ("eq", "neq"):
        return field + (" IS NULL" if operation == "eq" else " IS NOT NULL")
    if operation in _COMPARE:
        parameters.append(value)
        return f"{field} {_COMPARE[operation]} ${len(parameters)}"
    if (
        operation not in ("in", "notIn", "between")
        or not isinstance(value, Sequence)
        or isinstance(value, (str, bytes))
    ):
        raise ValueError("Invalid export filter operator or operands")
    start = len(parameters) + 1
    parameters.extend(value)
    if operation == "between":
        if len(value) != 2:
            raise ValueError("A between filter requires two operands")
        return f"{field} BETWEEN ${start} AND ${start + 1}"
    if not value:
        return "1 = 0" if operation == "in" else "1 = 1"
    slots = ", ".join(f"${index}" for index in range(start, len(parameters) + 1))
    return f"{field} {'IN' if operation == 'in' else 'NOT IN'} ({slots})"


def _duplicate(error: Exception) -> bool:
    if (sqlstate := getattr(error, "sqlstate", None)) is not None:
        return sqlstate == "23505"
    if (sqlite_code := getattr(error, "sqlite_errorcode", None)) is not None:
        return sqlite_code in {SQLITE_CONSTRAINT_PRIMARYKEY, SQLITE_CONSTRAINT_UNIQUE}
    message = str(error).lower()
    return any(
        marker in message
        for marker in (
            "duplicate key",
            "unique constraint",
            "unique_violation",
            "already exists",
        )
    )


def _too_large(max_bytes: int) -> ValueError:
    return ValueError(
        f"This import is larger than {max_bytes} bytes, and was not read past that. "
        "Pass a larger maxImportBytes to the provider to import it."
    )


async def _decode(data: CsvSource, max_bytes: int) -> str:
    if isinstance(data, str):
        if len(data) > max_bytes:
            raise _too_large(max_bytes)
        if not data.isascii():
            remaining = max_bytes
            for start in range(0, len(data), 16384):
                remaining -= len(
                    data[start : start + 16_384].encode("utf-8", errors="replace")
                )
                if remaining < 0:
                    raise _too_large(max_bytes)
        return data
    if isinstance(data, bytes):
        if len(data) > max_bytes:
            raise _too_large(max_bytes)
        return data.decode("utf-8", errors="replace")
    decode = getincrementaldecoder("utf-8")(errors="replace").decode
    reader = aiter(data)
    remaining = max_bytes
    with StringIO() as text:
        try:
            async for chunk in reader:
                remaining -= len(chunk)
                if remaining < 0:
                    raise _too_large(max_bytes)
                text.write(decode(chunk))
        except (Exception, CancelledError):
            if callable(close := getattr(reader, "aclose", None)):
                with suppress(Exception):
                    await close()
            raise
        text.write(decode(b"", final=True))
        return text.getvalue()


class CsvImportExport:
    def __init__(
        self,
        store: DataStore | None = None,
        *,
        delimiter: str = ",",
        default_batch_size: int = 1000,
        max_export_rows: int = 50_000,
        max_import_bytes: int = 50 * 1024 * 1024,
        max_import_rows: int = 250_000,
    ) -> None:
        self._store = store
        self._delimiter = validate_delimiter(delimiter)
        self._batch_size = default_batch_size
        self._max_export_rows = max_export_rows
        self._max_import_bytes = max_import_bytes
        self._max_import_rows = max_import_rows
        if default_batch_size < 1 or max_export_rows < 1:
            raise ValueError("Import batch size and export row limit must be positive")
        if any(
            type(limit) is not int or limit < 0
            for limit in (max_import_bytes, max_import_rows)
        ):
            raise ValueError("Import byte and row limits must be nonnegative integers")
        self._jobs: dict[str, ImportJobStatus] = {}

    def set_default_store(self, store: DataStore) -> None:
        if self._store is None:
            self._store = store

    def _datastore(self) -> DataStore:
        if self._store is None:
            raise LookupError("The import-export provider requires a database store")
        return self._store

    async def _import(
        self,
        table: str,
        read: Callable[[], Awaitable[Sequence[Mapping[str, object]]]],
        options: ImportOptions | None,
    ) -> ImportResult:
        identifier(table)
        store = self._datastore()
        settings = options or ImportOptions()
        batch_size = (
            self._batch_size if settings.batch_size is None else settings.batch_size
        )
        if type(batch_size) is not int or batch_size <= 0:
            raise ValueError("Import batch size must be a positive integer")
        job = str(uuid4())
        self._jobs[job] = {"jobId": job, "status": "processing"}
        imported = 0
        errors: list[ImportError] = []
        try:
            rows = await read()
            total = len(rows)
            for index, row in enumerate(rows, 1):
                mapped = {
                    settings.mapping.get(key, key): value for key, value in row.items()
                }
                if settings.validate_row is None or settings.validate_row(mapped):
                    try:
                        await store.create(table, mapped)
                    except Exception as error:  # noqa: BLE001 - report per-row failures without values
                        if not settings.skip_duplicates or not _duplicate(error):
                            errors.append(
                                {"row": index, "message": type(error).__name__}
                            )
                    else:
                        imported += 1
                if index % batch_size == 0 or index == total:
                    progress: ImportProgress = {
                        "processed": index,
                        "total": total,
                        "percentage": floor(index / total * 100 + 0.5),
                    }
                    self._jobs[job]["progress"] = progress
                    if settings.on_progress is not None:
                        settings.on_progress(progress.copy())
            result: ImportResult = {
                "jobId": job,
                "totalRows": total,
                "importedRows": imported,
                "skippedRows": total - imported,
                "errors": errors,
            }
            self._jobs[job] = {
                "jobId": job,
                "status": "completed",
                "result": deepcopy(result),
            }
            return result
        except (Exception, CancelledError) as error:
            self._jobs[job] = {
                "jobId": job,
                "status": "failed",
                "error": type(error).__name__,
            }
            raise

    async def import_csv(
        self, table: str, data: CsvSource, options: ImportOptions | None = None
    ) -> ImportResult:
        async def read() -> Sequence[Mapping[str, object]]:
            text = await _decode(data, self._max_import_bytes)
            return parse_csv(text, self._delimiter, max_rows=self._max_import_rows)

        return await self._import(table, read, options)

    async def import_json(
        self, table: str, data: Sequence[object], options: ImportOptions | None = None
    ) -> ImportResult:
        async def read() -> Sequence[Mapping[str, object]]:
            rows = []
            for row in data:
                if isinstance(row, Mapping):
                    rows.append(row)
                elif isinstance(row, (list, tuple)):
                    rows.append({str(index): value for index, value in enumerate(row)})
                else:
                    rows.append({"value": row})
            return rows

        return await self._import(table, read, options)

    async def export_json(
        self, table: str, query: ExportQuery | None = None
    ) -> list[Mapping[str, object]]:
        settings = query or {}
        columns = settings.get("columns", ())
        fields = ", ".join(map(identifier, columns)) if columns else "*"
        parameters: list[object] = []
        conditions = [_filter(rule, parameters) for rule in settings.get("filters", ())]
        sort = [
            identifier(term["field"])
            + (" DESC" if term["direction"] == "desc" else " ASC")
            for term in settings.get("orderBy", ())
        ]
        where = " WHERE " + " AND ".join(conditions) if conditions else ""
        order = " ORDER BY " + ", ".join(sort) if sort else ""
        limit = settings.get("limit", self._max_export_rows)
        if type(limit) is not int or limit < 0:
            raise ValueError("The export row limit must be a nonnegative integer")
        parameters.append(min(limit, self._max_export_rows))
        result = await self._datastore().database.query(
            f"SELECT {fields} FROM {identifier(table)}{where}{order} LIMIT ${len(parameters)}",
            parameters,
        )
        return list(result.rows)

    async def export_csv(self, table: str, query: ExportQuery | None = None) -> bytes:
        rows = await self.export_json(table, query)
        return format_csv(rows, (query or {}).get("columns"), self._delimiter).encode()

    async def export_excel(self, table: str, query: ExportQuery | None = None) -> bytes:
        rows = await self.export_json(table, query)
        return format_excel(rows, (query or {}).get("columns")).encode()

    async def get_job_status(self, job_id: str) -> ImportJobStatus:
        return deepcopy(self._jobs.get(job_id, {"jobId": job_id, "status": "pending"}))
