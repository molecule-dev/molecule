"""Private append-only NDJSON audit storage with size rotation."""

import asyncio
import json
import os
import re
from pathlib import Path
from threading import Lock
from time import time_ns

from molecule_api.audit import (
    AuditEntry,
    AuditExportFormat,
    AuditPage,
    AuditQuery,
    AuditRecord,
)
from molecule_api.bonds.audit_records import (
    export_records,
    from_file,
    new_record,
    page_result,
    pagination,
    record_json,
    select_filters,
    utc,
)

_MAX_SIZE = 10485760
_FILES_LOCK = Lock()


class FileAudit:
    """Write rotated files to an existing directory and read older audit records."""

    def __init__(
        self,
        directory: str | os.PathLike[str] = "./audit-logs",
        *,
        max_file_size: int = _MAX_SIZE,
        file_prefix: str = "audit",
    ) -> None:
        if type(max_file_size) is not int or max_file_size < 1:
            raise ValueError("Audit log rotation size must be positive.")
        if re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", file_prefix) is None:
            raise ValueError(
                "Audit file prefix must be a name without path separators."
            )
        self.directory = Path(directory)
        self._max_file_size = max_file_size
        self._prefix = file_prefix
        self._current: Path | None = None

    @classmethod
    def from_environment(cls) -> "FileAudit":
        return cls(os.getenv("AUDIT_LOG_DIRECTORY", "./audit-logs"))

    def _append(self, record: AuditRecord) -> None:
        payload = (record_json(record) + "\n").encode("utf-8")
        daily = self.directory / f"{self._prefix}-{record['timestamp'].date()}.ndjson"
        with _FILES_LOCK:
            remembered = self._current
            current = (
                remembered
                if remembered is not None and remembered.stem.startswith(daily.stem)
                else daily
            )
            try:
                bytes_used = current.stat().st_size
            except FileNotFoundError:
                bytes_used = 0
            if bytes_used and bytes_used + len(payload) > self._max_file_size:
                current = self.directory / f"{daily.stem}-{time_ns()}.ndjson"
            flags = (
                os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0)
            )
            with os.fdopen(os.open(current, flags, 0o600), "ab") as stream:
                stream.write(payload)
            self._current = current

    async def log(self, entry: AuditEntry) -> None:
        await asyncio.to_thread(self._append, new_record(entry))

    def _records(self, options: AuditQuery) -> list[AuditRecord]:
        try:
            paths = sorted(self.directory.glob(f"{self._prefix}*.ndjson"), reverse=True)
        except FileNotFoundError:
            return []
        filters = select_filters(options)
        start = utc(options["startDate"]) if "startDate" in options else None
        end = utc(options["endDate"]) if "endDate" in options else None
        records = []
        with _FILES_LOCK:
            for path in paths:
                if path.is_symlink():
                    continue
                try:
                    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
                    with os.fdopen(os.open(path, flags), "rb") as stream:
                        for line in stream:
                            try:
                                record = from_file(json.loads(line))
                            except (ValueError, UnicodeError):
                                continue
                            stamp = record["timestamp"]
                            if (
                                start is not None
                                and stamp < start
                                or end is not None
                                and stamp > end
                            ):
                                continue
                            if all(
                                record.get(key) == value
                                for key, value in filters.items()
                            ):
                                records.append(record)
                except OSError:
                    continue
        records.sort(key=lambda item: (item["timestamp"], item["id"]), reverse=True)
        return records

    async def query(self, options: AuditQuery) -> AuditPage:
        page, per_page = pagination(options)
        offset = (page - 1) * per_page
        rows = await asyncio.to_thread(self._records, options)
        return page_result(rows[offset : offset + per_page], len(rows), page, per_page)

    async def export(self, options: AuditQuery, format: AuditExportFormat) -> bytes:
        return export_records(await asyncio.to_thread(self._records, options), format)
