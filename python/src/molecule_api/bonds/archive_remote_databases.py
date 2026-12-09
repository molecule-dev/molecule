"""Project archives backed by native PostgreSQL and MySQL dump tools."""

import asyncio
import inspect
import os
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryFile
from typing import BinaryIO, Self
from urllib.parse import parse_qsl, quote, unquote, urlsplit

from molecule_api.bonds.archive_database_config import database_entries_from_environment
from molecule_api.project_archive import (
    ArchivePart,
    ProjectExternalStateCapture,
    ProjectExternalStateCaptureInput,
    ProjectExternalStateRecord,
    ProjectExternalStateRestoreInput,
)

type DatabaseURLs = Callable[[str], Sequence[str] | Awaitable[Sequence[str]]]
_PART_SAFE = "!~*'()"
_PG_SSL = {
    "sslmode": "PGSSLMODE",
    "sslcert": "PGSSLCERT",
    "sslkey": "PGSSLKEY",
    "sslrootcert": "PGSSLROOTCERT",
    "sslcrl": "PGSSLCRL",
}


@dataclass(frozen=True)
class DatabaseConnection:
    database: str
    arguments: tuple[str, ...] = ()
    environment: Mapping[str, str] = field(default_factory=dict, repr=False)


def _parsed_connection(
    url: str, schemes: frozenset[str]
) -> tuple[str, str, int | None, str, str, str]:
    try:
        parsed = urlsplit(url)
        database = unquote(parsed.path.removeprefix("/"), errors="strict")
        host = unquote(parsed.hostname or "", errors="strict")
        username = unquote(parsed.username or "", errors="strict")
        password = unquote(parsed.password or "", errors="strict")
        port = parsed.port
    except (ValueError, UnicodeError):
        raise ValueError("The database connection URL could not be parsed.") from None
    if (
        parsed.scheme not in schemes
        or not database
        or any("\0" in value for value in (database, host, username, password))
    ):
        raise ValueError(
            "The database connection URL must name a database and use the provider's scheme."
        )
    return database, host, port, username, password, parsed.query


def parse_postgresql_connection(url: str) -> DatabaseConnection:
    database, host, port, user, password, query = _parsed_connection(
        url, frozenset({"postgresql", "postgres"})
    )
    if "=" in database or database.startswith(("postgresql://", "postgres://")):
        raise ValueError("A PostgreSQL archive connection must identify one database.")
    env = {"PGDATABASE": database}
    for key, value in (
        ("PGHOST", host),
        ("PGPORT", str(port) if port else ""),
        ("PGUSER", user),
        ("PGPASSWORD", password),
    ):
        if value:
            env[key] = value
    for key, value in parse_qsl(query):
        if key in _PG_SSL:
            env[_PG_SSL[key]] = value
    return DatabaseConnection(database, environment=env)


def parse_mysql_connection(url: str) -> DatabaseConnection:
    database, host, port, user, password, _query = _parsed_connection(
        url, frozenset({"mysql"})
    )
    arguments = []
    if host:
        arguments.append(f"--host={host}")
    if port:
        arguments.append(f"--port={port}")
    if user:
        arguments.append(f"--user={user}")
    return DatabaseConnection(
        database, tuple(arguments), {"MYSQL_PWD": password} if password else {}
    )


async def _tool(
    executable: str,
    arguments: Sequence[str],
    env: Mapping[str, str],
    timeout: float,
    *,
    source: BinaryIO | None = None,
    destination: BinaryIO | None = None,
) -> None:
    try:
        process = await asyncio.create_subprocess_exec(
            executable,
            *arguments,
            env={**os.environ, **env},
            stdin=source if source is not None else asyncio.subprocess.DEVNULL,
            stdout=destination
            if destination is not None
            else asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
    except (OSError, ValueError):
        raise RuntimeError(
            f"Could not start the {Path(executable).name} database archive tool."
        ) from None
    try:
        async with asyncio.timeout(timeout):
            status = await process.wait()
    except BaseException:
        with suppress(ProcessLookupError):
            process.kill()
        await process.wait()
        raise
    if status:
        raise RuntimeError(
            f"Database archive tool {Path(executable).name} exited with status {status}."
        )


class _RemoteDatabaseArchive:
    kind: str
    _suffix: str

    def __init__(
        self,
        database_urls: DatabaseURLs,
        dump: str,
        restore: str,
        timeout_seconds: float,
    ) -> None:
        self._database_urls = database_urls
        self._dump_tool = dump
        self._restore_tool = restore
        self._timeout = timeout_seconds

    def _parse(self, url: str) -> DatabaseConnection:
        raise NotImplementedError

    def _dump_args(self, connection: DatabaseConnection) -> Sequence[str]:
        raise NotImplementedError

    def _restore_args(self, connection: DatabaseConnection) -> Sequence[str]:
        raise NotImplementedError

    async def _connections(self, project_id: str) -> dict[str, DatabaseConnection]:
        urls = self._database_urls(project_id)
        if inspect.isawaitable(urls):
            urls = await urls
        if not isinstance(urls, (list, tuple)) or any(
            not isinstance(url, str) or not url for url in urls
        ):
            raise ValueError(
                "database_urls must return a list or tuple of non-empty connection URLs."
            )
        result = {}
        for url in urls:
            connection = self._parse(url)
            if connection.database in result:
                raise ValueError(
                    "The archive configuration has duplicate database names."
                )
            result[connection.database] = connection
        return result

    async def capture(
        self, request: ProjectExternalStateCaptureInput
    ) -> ProjectExternalStateCapture:
        connections = await self._connections(request["projectId"])
        parts: list[ArchivePart] = []
        records: list[ProjectExternalStateRecord] = []
        for database, connection in connections.items():
            with TemporaryFile(dir=request["workDir"]) as destination:
                await _tool(
                    self._dump_tool,
                    self._dump_args(connection),
                    connection.environment,
                    self._timeout,
                    destination=destination,
                )
                length = os.fstat(destination.fileno()).st_size
                destination.seek(0)
                content = await asyncio.to_thread(destination.read)
            if not content or len(content) != length:
                raise ValueError(
                    "The database dump produced no bytes or changed while it was being read."
                )
            name = (
                f"database/{self.kind}/{quote(database, safe=_PART_SAFE)}{self._suffix}"
            )
            parts.append(
                {
                    "path": name,
                    "content": content,
                    "kind": "database",
                    "meta": {"engine": self.kind, "database": database},
                }
            )
            records.append({"kind": self.kind, "id": database, "part": name})
        return {"parts": parts, "records": records}

    async def restore(self, request: ProjectExternalStateRestoreInput) -> None:
        connections = await self._connections(request["projectId"])
        jobs = []
        seen = set()
        for record in request["records"]:
            connection = connections.get(record["id"])
            if (
                connection is None
                or record["kind"] != self.kind
                or connection.database in seen
            ):
                raise ValueError(
                    "The archived database has an unexpected or duplicate destination."
                )
            part = record.get("part")
            if not part:
                raise ValueError("The archived database has no dump part.")
            path = Path(request["partPath"](part))
            if not path.is_absolute() or not path.is_file():
                raise ValueError(
                    "The database part resolver must name an absolute file path."
                )
            jobs.append((connection, path))
            seen.add(connection.database)
        for connection, path in jobs:
            with path.open("rb") as source:
                await _tool(
                    self._restore_tool,
                    self._restore_args(connection),
                    connection.environment,
                    self._timeout,
                    source=source,
                )


class PostgreSQLExternalState(_RemoteDatabaseArchive):
    kind = "postgresql"
    _suffix = ".dump"

    @classmethod
    def from_environment(cls) -> Self:
        return cls(database_entries_from_environment(cls.kind))

    def __init__(
        self,
        database_urls: DatabaseURLs,
        *,
        dump: str = "pg_dump",
        restore: str = "pg_restore",
        timeout_seconds: float = 1800,
    ) -> None:
        super().__init__(database_urls, dump, restore, timeout_seconds)

    def _parse(self, url: str) -> DatabaseConnection:
        return parse_postgresql_connection(url)

    def _dump_args(self, connection: DatabaseConnection) -> Sequence[str]:
        return (
            "--format=custom",
            "--no-owner",
            "--no-privileges",
            "--",
            connection.database,
        )

    def _restore_args(self, connection: DatabaseConnection) -> Sequence[str]:
        return (
            "--clean",
            "--if-exists",
            "--no-owner",
            "--no-privileges",
            "--single-transaction",
            "--dbname",
            connection.database,
        )


class MySQLExternalState(_RemoteDatabaseArchive):
    kind = "mysql"
    _suffix = ".sql"

    @classmethod
    def from_environment(cls) -> Self:
        return cls(database_entries_from_environment(cls.kind))

    def __init__(
        self,
        database_urls: DatabaseURLs,
        *,
        dump: str = "mysqldump",
        restore: str = "mysql",
        timeout_seconds: float = 1800,
    ) -> None:
        super().__init__(database_urls, dump, restore, timeout_seconds)

    def _parse(self, url: str) -> DatabaseConnection:
        return parse_mysql_connection(url)

    def _dump_args(self, connection: DatabaseConnection) -> Sequence[str]:
        return (
            *connection.arguments,
            "--single-transaction",
            "--routines",
            "--triggers",
            "--events",
            "--no-tablespaces",
            "--",
            connection.database,
        )

    def _restore_args(self, connection: DatabaseConnection) -> Sequence[str]:
        return (
            *connection.arguments,
            "--binary-mode",
            "--local-infile=0",
            "--",
            connection.database,
        )
