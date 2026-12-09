"""Portable SQLite dumps and file-backed DuckDB project state snapshots."""

import asyncio
import inspect
import sqlite3
from collections.abc import Awaitable, Callable, Iterator, Sequence
from contextlib import closing, contextmanager
from pathlib import Path
from stat import S_ISREG
from tempfile import NamedTemporaryFile
from typing import BinaryIO, Self
from urllib.parse import quote

from molecule_api.bonds.archive_database_config import database_entries_from_environment
from molecule_api.project_archive import (
    ArchivePart,
    ProjectExternalStateCapture,
    ProjectExternalStateCaptureInput,
    ProjectExternalStateRecord,
    ProjectExternalStateRestoreInput,
)

type DatabasePaths = Callable[[str], Sequence[str] | Awaitable[Sequence[str]]]
_PART_SAFE = "!~*'()"


def _file_stamp(path: Path) -> tuple[int, int, int, int, int]:
    stat = path.stat()
    if not S_ISREG(stat.st_mode):
        raise ValueError("An archived database must be a regular file.")
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _optional_stamp(path: Path) -> tuple[int, int, int, int, int] | None:
    try:
        return _file_stamp(path)
    except FileNotFoundError:
        return None


@contextmanager
def _restore_file(destination: Path) -> Iterator[Path]:
    destination.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(
        dir=destination.parent, suffix=".restore", delete=False
    ) as output:
        path = Path(output.name)
    try:
        yield path
    finally:
        path.unlink(missing_ok=True)


def _copy_stream(source: BinaryIO, target: BinaryIO) -> None:
    while chunk := source.read(1024 * 1024):
        target.write(chunk)


class _LocalDatabaseArchive:
    kind: str
    _part_suffix = ""

    def __init__(self, database_paths: DatabasePaths) -> None:
        self._database_paths = database_paths

    @classmethod
    def from_environment(cls) -> Self:
        return cls(database_entries_from_environment(cls.kind))

    async def _paths(self, project_id: str) -> list[str]:
        paths = self._database_paths(project_id)
        if inspect.isawaitable(paths):
            paths = await paths
        if not isinstance(paths, (list, tuple)) or any(
            not isinstance(path, str) or not path or not Path(path).is_absolute()
            for path in paths
        ):
            raise ValueError(
                "database_paths must return a list or tuple of absolute database paths."
            )
        if len({Path(path).resolve() for path in paths}) != len(paths):
            raise ValueError("database_paths returned duplicate database files.")
        return list(paths)

    def _part(
        self, path: str, content: bytes
    ) -> tuple[ArchivePart, ProjectExternalStateRecord]:
        artifact_path = (
            f"database/{self.kind}/{quote(path, safe=_PART_SAFE)}{self._part_suffix}"
        )
        return (
            {
                "path": artifact_path,
                "content": content,
                "kind": "database",
                "meta": {"engine": self.kind, "source": path},
            },
            {"kind": self.kind, "id": path, "part": artifact_path},
        )

    def _capture(self, paths: Sequence[str]) -> ProjectExternalStateCapture:
        for path in paths:
            _file_stamp(Path(path))
        parts: list[ArchivePart] = []
        records: list[ProjectExternalStateRecord] = []
        for path in paths:
            for source, content in self._read(path):
                part, record = self._part(source, content)
                parts.append(part)
                records.append(record)
        return {"parts": parts, "records": records}

    def _read(self, path: str) -> list[tuple[str, bytes]]:
        raise NotImplementedError

    async def capture(
        self, request: ProjectExternalStateCaptureInput
    ) -> ProjectExternalStateCapture:
        paths = await self._paths(request["projectId"])
        return await asyncio.to_thread(self._capture, paths)

    def _prepare_restore(
        self, paths: Sequence[str], request: ProjectExternalStateRestoreInput
    ) -> dict[str, Path]:
        allowed = self._allowed_paths(paths)
        restore: dict[str, Path] = {}
        for record in request["records"]:
            destination, part = record["id"], record.get("part")
            if (
                record["kind"] != self.kind
                or destination not in allowed
                or destination in restore
            ):
                raise ValueError(
                    "The archive has an unexpected or duplicate database destination."
                )
            if not part:
                raise ValueError(
                    "The external database record is missing its archived part."
                )
            source = Path(request["partPath"](part))
            if not source.is_absolute():
                raise ValueError("The part resolver must return an absolute file path.")
            _file_stamp(source)
            restore[destination] = source
        return restore

    def _allowed_paths(self, paths: Sequence[str]) -> set[str]:
        return set(paths)

    def _restore(
        self, paths: Sequence[str], request: ProjectExternalStateRestoreInput
    ) -> None:
        raise NotImplementedError

    async def restore(self, request: ProjectExternalStateRestoreInput) -> None:
        paths = await self._paths(request["projectId"])
        await asyncio.to_thread(self._restore, paths, request)


def _restore_authorizer(
    action: int,
    _arg1: str | None,
    _arg2: str | None,
    _db: str | None,
    _trigger: str | None,
) -> int:
    return (
        sqlite3.SQLITE_DENY
        if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH)
        else sqlite3.SQLITE_OK
    )


class SQLiteExternalState(_LocalDatabaseArchive):
    kind = "sqlite"
    _part_suffix = ".sql"

    def _read(self, path: str) -> list[tuple[str, bytes]]:
        try:
            with (
                closing(
                    sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True)
                ) as original,
                closing(sqlite3.connect(":memory:")) as snapshot,
            ):
                original.backup(snapshot, pages=256)
                sql = (
                    "PRAGMA foreign_keys=OFF;\n" + "\n".join(snapshot.iterdump()) + "\n"
                )
                return [(path, sql.encode())]
        except sqlite3.Error:
            raise ValueError(
                "SQLite could not capture the configured database."
            ) from None

    def _restore(
        self, paths: Sequence[str], request: ProjectExternalStateRestoreInput
    ) -> None:
        records = self._prepare_restore(paths, request)
        for path, source in records.items():
            destination = Path(path)
            sql = source.read_text(encoding="utf-8")
            with _restore_file(destination) as staged:
                try:
                    with closing(sqlite3.connect(staged)) as database:
                        database.set_authorizer(_restore_authorizer)
                        database.executescript(sql)
                        if database.in_transaction or database.execute(
                            "PRAGMA quick_check"
                        ).fetchone() != ("ok",):
                            raise sqlite3.DatabaseError
                except sqlite3.Error:
                    raise ValueError(
                        "SQLite could not restore the archived database."
                    ) from None
                staged.replace(destination)
                for suffix in ("-wal", "-shm", "-journal"):
                    Path(path + suffix).unlink(missing_ok=True)


class DuckDBExternalState(_LocalDatabaseArchive):
    kind = "duckdb"

    def _read(self, path: str) -> list[tuple[str, bytes]]:
        base, wal = Path(path), Path(path + ".wal")
        initial_base, initial_wal = _file_stamp(base), _optional_stamp(wal)
        parts = [(path, base.read_bytes())]
        if initial_wal is not None:
            parts.append((str(wal), wal.read_bytes()))
        if _file_stamp(base) != initial_base or _optional_stamp(wal) != initial_wal:
            raise ValueError(
                "DuckDB changed during capture. Quiesce the database before retrying."
            )
        return parts

    def _allowed_paths(self, paths: Sequence[str]) -> set[str]:
        return {*paths, *(path + ".wal" for path in paths)}

    def _restore(
        self, paths: Sequence[str], request: ProjectExternalStateRestoreInput
    ) -> None:
        records = self._prepare_restore(paths, request)
        for path in paths:
            wal = path + ".wal"
            if wal in records and path not in records:
                raise ValueError("The DuckDB WAL has no accompanying database part.")
        for path, source in records.items():
            destination = Path(path)
            with _restore_file(destination) as staged:
                with source.open("rb") as old, staged.open("wb") as new:
                    _copy_stream(old, new)
                staged.replace(destination)
        for path in paths:
            if path in records and path + ".wal" not in records:
                Path(path + ".wal").unlink(missing_ok=True)
