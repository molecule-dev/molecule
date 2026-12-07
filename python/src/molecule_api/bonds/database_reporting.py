"""Database-backed report queries, exports, and scheduled delivery."""

import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from decimal import Decimal
from html import escape
from typing import TypedDict, cast
from uuid import uuid4

from molecule_api.bonds.reporting_queries import (
    BuiltQuery,
    build_aggregate_count_sql,
    build_aggregate_sql,
    build_time_series_sql,
    sanitize_identifier,
)
from molecule_api.database import Database, DataStore, Row
from molecule_api.reporting import (
    AggregateQuery,
    AggregateResult,
    ExportFormat,
    ReportQuery,
    ScheduledReport,
    TimeSeriesPoint,
    TimeSeriesQuery,
    TimeSeriesResult,
)

_SPREADSHEET_NS = "urn:schemas-microsoft-com:office:spreadsheet"
_SPREADSHEET_HEADER = (
    '<?xml version="1.0"?>\n<?mso-application progid="Excel.Sheet"?>\n'
)
_WORKBOOK = f'<Workbook xmlns="{_SPREADSHEET_NS}" xmlns:ss="{_SPREADSHEET_NS}">'
_INTEGER = re.compile(r"[+-]?[0-9]+")
_NUMBER_TEXT = re.compile(r"-?[0-9]+(?:\.[0-9]+)?")


class StoredSchedule(TypedDict):
    id: str
    name: str
    query: ReportQuery
    format: ExportFormat
    schedule: str
    recipients: list[str]
    createdAt: str | None
    lastRunAt: str | None


class ReportDelivery(TypedDict):
    schedule: StoredSchedule
    data: bytes
    recipients: list[str]
    format: ExportFormat


class DeliveryFailure(TypedDict):
    id: str
    error: str


class RunDueReportsResult(TypedDict):
    delivered: list[str]
    skipped: list[str]
    failed: list[DeliveryFailure]


def parse_cron_field(field: str, lower: int, upper: int) -> set[int]:
    """Expand a five-field cron component within its bounded calendar domain."""
    values: set[int] = set()
    for item in field.split(","):
        interval, separator, raw_step = item.partition("/")
        if separator and (not _INTEGER.fullmatch(raw_step) or int(raw_step) <= 0):
            raise ValueError(f"Invalid cron step in field {field!r}")
        step = int(raw_step) if separator else 1
        if interval in {"*", ""}:
            start, end = lower, upper
        else:
            first, dash, last = interval.partition("-")
            if not _INTEGER.fullmatch(first) or (dash and not _INTEGER.fullmatch(last)):
                raise ValueError(f"Invalid cron field {field!r}")
            start = int(first)
            end = int(last) if dash else upper if separator else start
        values.update(
            value
            for value in range(lower, upper + 1)
            if start <= value <= end and (value - start) % step == 0
        )
    return values


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def cron_matches(expression: str, when: datetime) -> bool:
    fields = expression.split()
    if len(fields) != 5:
        raise ValueError(
            f"Unsupported cron expression (expected 5 fields): {expression!r}"
        )
    minute, hour, day, month, weekday = fields
    utc = _utc(when)
    day_match = utc.day in parse_cron_field(day, 1, 31)
    weekday_values = parse_cron_field(weekday, 0, 7)
    weekday_number = (utc.weekday() + 1) % 7
    weekday_match = weekday_number in weekday_values or (
        weekday_number == 0 and 7 in weekday_values
    )
    calendar_match = (
        day_match or weekday_match
        if day != "*" and weekday != "*"
        else day_match and weekday_match
    )
    return (
        utc.minute in parse_cron_field(minute, 0, 59)
        and utc.hour in parse_cron_field(hour, 0, 23)
        and utc.month in parse_cron_field(month, 1, 12)
        and calendar_match
    )


def is_schedule_due(schedule: StoredSchedule, now: datetime) -> bool:
    if not cron_matches(schedule["schedule"], now):
        return False
    if schedule["lastRunAt"]:
        try:
            last_run = _utc(datetime.fromisoformat(schedule["lastRunAt"]))
            return last_run.replace(second=0, microsecond=0) != _utc(now).replace(
                second=0, microsecond=0
            )
        except ValueError:
            pass
    return True


def _date_text(value: object) -> str:
    return (
        _utc(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if isinstance(value, datetime)
        else str(value)
    )


def _json_value(value: object) -> str:
    if isinstance(value, (datetime, Decimal)):
        return _date_text(value)
    raise TypeError(f"Unsupported reporting value type {type(value).__name__}")


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(value).lower()
    return _date_text(value)


def _csv_cell(value: object) -> str:
    text = _text(value)
    if text[:1] in {"=", "+", "-", "@", "\t", "\r"} and not (
        isinstance(value, (int, float, Decimal)) or _NUMBER_TEXT.fullmatch(text)
    ):
        text = "'" + text
    return (
        '"' + text.replace('"', '""') + '"'
        if any(character in text for character in ',"\n\r')
        else text
    )


def _spreadsheet_row(values: list[object]) -> str:
    cells = []
    for value in values:
        cell_type = "Number" if type(value) in {int, float} else "String"
        cells.append(
            f'<Cell><Data ss:Type="{cell_type}">{escape(_text(value), quote=False).replace(chr(34), "&quot;")}</Data></Cell>'
        )
    return "<Row>" + "".join(cells) + "</Row>"


def _format_export(rows: list[Row], format: ExportFormat) -> bytes:
    if format == "json":
        return json.dumps(
            rows, default=_json_value, indent=2, ensure_ascii=False
        ).encode()
    columns = list(rows[0]) if rows else []
    if format == "csv":
        if not columns:
            return b""
        lines = [",".join(map(_csv_cell, columns))]
        lines.extend(
            ",".join(_csv_cell(row.get(column)) for column in columns) for row in rows
        )
        return "\n".join(lines).encode()
    if format == "xlsx":
        sheet = '<Worksheet ss:Name="Report">'
        if not columns:
            return f"{_SPREADSHEET_HEADER}{_WORKBOOK}{sheet}<Table></Table></Worksheet></Workbook>".encode()
        spreadsheet = [
            _SPREADSHEET_HEADER.rstrip("\n"),
            _WORKBOOK,
            sheet,
            "<Table>",
            _spreadsheet_row(list(columns)),
        ]
        spreadsheet.extend(
            _spreadsheet_row([row.get(column) for column in columns]) for row in rows
        )
        return "\n".join(
            [*spreadsheet, "</Table>", "</Worksheet>", "</Workbook>"]
        ).encode()
    raise ValueError(f"Unsupported report format {format!r}")


def _load_json_column[T](value: object, fallback: T, expected: type) -> T:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return fallback
    return cast(T, value) if isinstance(value, expected) else fallback


def _stored(row: Row) -> StoredSchedule:
    fallback: AggregateQuery = {"table": "", "measures": []}
    return {
        "id": row["id"],
        "name": row["name"],
        "query": _load_json_column(row["query"], fallback, dict),
        "format": row["format"],
        "schedule": row["schedule"],
        "recipients": _load_json_column(row["recipients"], [], list),
        "createdAt": _date_text(row["created_at"]) if row["created_at"] else None,
        "lastRunAt": _date_text(row["last_run_at"]) if row["last_run_at"] else None,
    }


class DatabaseReporting:
    """Run reports through one bonded database and serialize scheduled delivery."""

    def __init__(
        self,
        database: Database,
        *,
        table_prefix: str = "_reporting_",
        max_rows: int = 10_000,
    ) -> None:
        self.database = database
        self.max_rows = max_rows
        self._store = DataStore(database)
        self._sqlite = getattr(database, "provider", None) == "sqlite"
        self._table = f'"{sanitize_identifier(table_prefix)}schedules"'
        self._initialized = False
        self._ready = asyncio.Lock()

    async def _rows(self, query: BuiltQuery) -> list[Row]:
        return (await self.database.query(query.sql, query.params)).rows

    async def aggregate(self, query: AggregateQuery) -> AggregateResult:
        rows = await self._rows(build_aggregate_sql(query, self.max_rows))
        count = await self._rows(build_aggregate_count_sql(query))
        return {"rows": rows, "total": int(count[0]["total"]) if count else 0}

    async def time_series(self, query: TimeSeriesQuery) -> TimeSeriesResult:
        rows = await self._rows(build_time_series_sql(query, sqlite=self._sqlite))
        points: list[TimeSeriesPoint] = [
            {
                "date": _date_text(row["date"]),
                "values": {
                    key: (value if type(value) in {int, float} else float(value or 0))
                    for key, value in row.items()
                    if key != "date"
                },
            }
            for row in rows
        ]
        return {"points": points, "interval": query["interval"]}

    async def export(self, query: ReportQuery, format: ExportFormat) -> bytes:
        if "dateField" in query:
            series = await self.time_series(cast(TimeSeriesQuery, query))
            rows = [
                {"date": point["date"], **point["values"]} for point in series["points"]
            ]
        else:
            rows = await self._rows(
                build_aggregate_sql(cast(AggregateQuery, query), self.max_rows)
            )
        return _format_export(rows, format)

    async def _ensure_schema(self) -> None:
        async with self._ready:
            if self._initialized:
                return
            timestamp = "TEXT" if self._sqlite else "TIMESTAMPTZ"
            json_type = "TEXT" if self._sqlite else "JSONB"
            current_timestamp = "CURRENT_TIMESTAMP" if self._sqlite else "NOW()"
            async with self.database.transaction():
                await self._store.lock_key(f"reporting:schema:{self._table}")
                await self.database.query(f"""CREATE TABLE IF NOT EXISTS {self._table} (
                    "id" TEXT PRIMARY KEY,
                    "name" TEXT NOT NULL,
                    "query" {json_type} NOT NULL,
                    "format" TEXT NOT NULL,
                    "schedule" TEXT NOT NULL,
                    "recipients" {json_type},
                    "created_at" {timestamp} DEFAULT {current_timestamp},
                    "last_run_at" {timestamp}
                )""")
                await self.database.migrate(
                    [
                        f'ALTER TABLE {self._table} ADD COLUMN IF NOT EXISTS "last_run_at" {timestamp}'
                    ]
                )
            self._initialized = True

    async def schedule(self, report: ScheduledReport) -> str:
        await self._ensure_schema()
        schedule_id = str(uuid4())
        query = report["query"]
        recipients = report.get("recipients")
        prepared = json.dumps(query, default=_json_value)
        encoded_query = prepared if self._sqlite else json.loads(prepared)
        encoded_recipients = (
            json.dumps(recipients)
            if self._sqlite and recipients is not None
            else recipients
        )
        await self.database.query(
            f'INSERT INTO {self._table} ("id", "name", "query", "format", "schedule", "recipients") VALUES ($1, $2, $3, $4, $5, $6)',
            (
                schedule_id,
                report["name"],
                encoded_query,
                report["format"],
                report["schedule"],
                encoded_recipients,
            ),
        )
        return schedule_id

    async def cancel_schedule(self, schedule_id: str) -> None:
        await self._ensure_schema()
        await self.database.query(
            f'DELETE FROM {self._table} WHERE "id" = $1', (schedule_id,)
        )

    async def list_schedules(self) -> list[StoredSchedule]:
        await self._ensure_schema()
        result = await self.database.query(
            f'SELECT * FROM {self._table} ORDER BY "created_at" ASC'
        )
        return [_stored(row) for row in result.rows]

    async def run_due_reports(
        self,
        deliver: Callable[[ReportDelivery], Awaitable[None]],
        *,
        now: datetime | None = None,
        is_due: Callable[[StoredSchedule, datetime], bool] = is_schedule_due,
    ) -> RunDueReportsResult:
        now = _utc(now or datetime.now(UTC))
        result: RunDueReportsResult = {"delivered": [], "skipped": [], "failed": []}
        for item in await self.list_schedules():
            schedule_id = item["id"]
            try:
                async with self.database.transaction():
                    await self._store.lock_key(f"reporting:{self._table}:{schedule_id}")
                    row = await self.database.query(
                        f'SELECT * FROM {self._table} WHERE "id" = $1', (schedule_id,)
                    )
                    if not row.rows or not is_due(
                        schedule := _stored(row.rows[0]), now
                    ):
                        result["skipped"].append(schedule_id)
                        continue
                    data = await self.export(schedule["query"], schedule["format"])
                    await deliver(
                        {
                            "schedule": schedule,
                            "data": data,
                            "recipients": schedule["recipients"],
                            "format": schedule["format"],
                        }
                    )
                    await self.database.query(
                        f'UPDATE {self._table} SET "last_run_at" = $1 WHERE "id" = $2',
                        (_date_text(now) if self._sqlite else now, schedule_id),
                    )
                result["delivered"].append(schedule_id)
            except Exception as error:  # noqa: BLE001 - A delivery callback can raise any exception.
                result["failed"].append({"id": schedule_id, "error": str(error)})
        return result
