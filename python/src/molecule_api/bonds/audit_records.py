"""Shared audit timestamps, pagination, and wire formats."""

import json
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import cast
from uuid import uuid4

from molecule_api.audit import (
    AuditEntry,
    AuditExportFormat,
    AuditPage,
    AuditQuery,
    AuditRecord,
)

_COLUMNS = (
    "id",
    "actor",
    "action",
    "resource",
    "resourceId",
    "details",
    "ip",
    "userAgent",
    "timestamp",
)


def utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def timestamp_text(value: datetime) -> str:
    return utc(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def timestamp_value(value: str | datetime) -> datetime:
    return utc(datetime.fromisoformat(value) if isinstance(value, str) else value)


def _encode_unknown(value: object) -> str:
    if isinstance(value, datetime):
        return timestamp_text(value)
    raise TypeError("Audit details must be JSON serializable.")


def record_json(value: object, *, indent: int | None = None) -> str:
    return json.dumps(
        value,
        separators=(",", ":") if indent is None else None,
        indent=indent,
        default=_encode_unknown,
        ensure_ascii=False,
        allow_nan=False,
    )


def new_record(entry: AuditEntry) -> AuditRecord:
    record: AuditRecord = {
        "id": str(uuid4()),
        "actor": entry["actor"],
        "action": entry["action"],
        "resource": entry["resource"],
        "timestamp": timestamp_value(timestamp_text(datetime.now(UTC))),
    }
    for key in ("resourceId", "details", "ip", "userAgent"):
        if key in entry:
            record[key] = entry[key]
    return record


def from_file(value: object) -> AuditRecord:
    if not isinstance(value, dict) or any(
        not isinstance(value.get(name), str)
        for name in ("id", "actor", "action", "resource", "timestamp")
    ):
        raise ValueError("Invalid audit record")
    return cast(
        AuditRecord, {**value, "timestamp": timestamp_value(value["timestamp"])}
    )


def pagination(options: AuditQuery) -> tuple[int, int]:
    page, per_page = options.get("page", 1), options.get("perPage", 20)
    if page < 1 or per_page < 1:
        raise ValueError("Audit page and page size must be positive.")
    return page, per_page


def page_result(
    records: list[AuditRecord], total: int, page: int, per_page: int
) -> AuditPage:
    return {
        "data": records,
        "total": total,
        "page": page,
        "perPage": per_page,
        "totalPages": (total + per_page - 1) // per_page,
    }


def select_filters(query: AuditQuery) -> dict[str, str]:
    return {
        name: query[name]
        for name in ("actor", "action", "resource", "resourceId")
        if query.get(name)
    }


def export_records(records: Sequence[AuditRecord], format: AuditExportFormat) -> bytes:
    if format == "json":
        return record_json(records, indent=2).encode("utf-8")
    if format != "csv":
        raise ValueError("Unsupported audit export format.")
    lines = [",".join(_COLUMNS)]
    for record in records:
        row = dict(record)
        row["timestamp"] = timestamp_text(record["timestamp"])
        if "details" in record:
            row["details"] = record_json(record["details"])
        lines.append(",".join(_csv_cell(str(row.get(key) or "")) for key in _COLUMNS))
    return "\n".join(lines).encode("utf-8")


def _csv_cell(value: str) -> str:
    if any(character in value for character in ('"', ',', '\r', '\n')):
        return '"' + value.replace('"', '""') + '"'
    return value
