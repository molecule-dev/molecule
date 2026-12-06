"""Database-backed audit recording and consistent filtered pagination."""

import json
from datetime import datetime
from typing import cast

from molecule_api.audit import (
    AuditEntry,
    AuditExportFormat,
    AuditPage,
    AuditQuery,
    AuditRecord,
)
from molecule_api.bonds.audit_records import (
    export_records,
    new_record,
    page_result,
    pagination,
    record_json,
    select_filters,
    timestamp_text,
    timestamp_value,
    utc,
)
from molecule_api.database import Database, DataStore, Row, identifier

_OPTIONAL = {
    "resourceId": "resource_id",
    "details": "details",
    "ip": "ip",
    "userAgent": "user_agent",
}


def _record(row: Row) -> AuditRecord:
    result: dict = {
        "id": row["id"],
        "actor": row["actor"],
        "action": row["action"],
        "resource": row["resource"],
        "timestamp": timestamp_value(row["timestamp"]),
    }
    for field, column in _OPTIONAL.items():
        if row[column] is not None:
            value = row[column]
            result[field] = (
                json.loads(value)
                if field == "details" and isinstance(value, str)
                else value
            )
    return cast(AuditRecord, result)


class DatabaseAudit:
    """Write audit rows through the active database bond."""

    def __init__(self, database: Database, table_name: str = "audit_log") -> None:
        self.store = DataStore(database)
        self._name = table_name
        self._table = identifier(table_name)
        self._date_type: int | None = None
        self.migration: str | None = None

    @classmethod
    def for_application(cls, database: Database) -> "DatabaseAudit":
        provider = cls(database)
        provider.migration = "audit_log.sql"
        return provider

    async def _timestamp(self, value: datetime) -> datetime | str:
        if getattr(self.store.database, "provider", None) != "postgresql":
            return timestamp_text(value)
        if self._date_type is None:
            result = await self.store.database.query(
                f"SELECT timestamp FROM {self._table} LIMIT 0"
            )
            self._date_type = result.fields[0].data_type_id
        if self._date_type == 1184:
            return utc(value)
        if self._date_type == 1114:
            return utc(value).replace(tzinfo=None)
        return timestamp_text(value)

    async def log(self, entry: AuditEntry) -> None:
        record = new_record(entry)
        columns = {
            "id": record["id"],
            "actor": entry["actor"],
            "action": entry["action"],
            "resource": entry["resource"],
            "timestamp": await self._timestamp(record["timestamp"]),
        }
        for field, column in _OPTIONAL.items():
            value = entry.get(field)
            columns[column] = (
                record_json(value)
                if field == "details" and value is not None
                else value
            )
        await self.store.create(self._name, columns)

    async def _where(self, options: AuditQuery) -> tuple[str, tuple[object, ...]]:
        clauses = []
        values: list[object] = []
        for key, value in select_filters(options).items():
            values.append(value)
            clauses.append(f"{identifier(_OPTIONAL.get(key, key))} = ${len(values)}")
        for key, operator in (("startDate", ">="), ("endDate", "<=")):
            if key in options:
                values.append(await self._timestamp(options[key]))
                clauses.append(f"timestamp {operator} ${len(values)}")
        return (" WHERE " + " AND ".join(clauses) if clauses else "", tuple(values))

    async def query(self, options: AuditQuery) -> AuditPage:
        page, per_page = pagination(options)
        where, values = await self._where(options)
        offset = (page - 1) * per_page
        result = await self.store.database.query(
            f"""
            WITH matched AS (SELECT * FROM {self._table}{where}),
            page_rows AS (
                SELECT * FROM matched ORDER BY timestamp DESC, id DESC
                LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}
            ), counted AS (SELECT count(*) AS total FROM matched)
            SELECT page_rows.*, counted.total
            FROM counted LEFT JOIN page_rows ON TRUE
            ORDER BY page_rows.timestamp DESC, page_rows.id DESC
            """,
            (*values, per_page, offset),
        )
        return page_result(
            [_record(row) for row in result.rows if row["id"] is not None],
            int(result.rows[0]["total"]),
            page,
            per_page,
        )

    async def export(self, options: AuditQuery, format: AuditExportFormat) -> bytes:
        where, values = await self._where(options)
        result = await self.store.database.query(
            f"SELECT * FROM {self._table}{where} ORDER BY timestamp DESC, id DESC",
            values,
        )
        return export_records([_record(row) for row in result.rows], format)
