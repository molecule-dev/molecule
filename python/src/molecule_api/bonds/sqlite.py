"""SQLite database provider and PostgreSQL placeholder translation."""

import asyncio
import json
import os
import re
import sqlite3
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from uuid import uuid4

import aiosqlite

from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.database import (
    Field,
    PoolStatistics,
    QueryResult,
    SqlCapabilities,
    Values,
)
from molecule_api.secrets import SecretDefinition
from molecule_api.sql_script import migration_body, rewrite_sql_code, sql_code_mask

_QUEUE_WAIT_SECONDS = 30

SQL_CAPABILITIES: SqlCapabilities = {
    "fk-referential-action": {
        "support": "native",
        "note": "SQLite enforces referential actions with foreign key enforcement enabled.",
    },
    "partial-index": {
        "support": "native",
        "note": "The bond preserves partial index predicates while translating PostgreSQL syntax.",
    },
    "unique-partial-index": {
        "support": "native",
        "note": "SQLite enforces uniqueness only on rows that match the predicate.",
    },
}

_PARAMETER = re.compile(r"(?<![\w$])\$([0-9]+)")
_POSTGRES_CAST = re.compile(
    r"::\s*(?:[a-z_][\w$]*\.)*[a-z_][\w$]*"
    r"(?:\s+(?:precision|varying)\b)?(?:\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\))?"
    r"(?:\s+(?:with|without)\s+time\s+zone\b)?(?:\s*\[\])*",
    re.IGNORECASE,
)
_INDEX_ACCESS = re.compile(r"\s+USING\s+(?:gin|btree|hash|gist)\b", re.IGNORECASE)
_SQL_IDENTIFIER = r'(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z_0-9]*)'
_CONDITIONAL_COLUMN = re.compile(
    r"\s*(?:(?:--[^\n]*\n|/\*.*?\*/)\s*)*"
    rf"ALTER\s+TABLE\s+(?P<table>{_SQL_IDENTIFIER})\s+"
    r"(?:ADD\s+COLUMN\s+(?P<add_guard>IF\s+NOT\s+EXISTS\s+)"
    r"|DROP\s+COLUMN\s+(?P<drop_guard>IF\s+EXISTS\s+))"
    rf"(?P<column>{_SQL_IDENTIFIER})(?=\s|;|$)",
    re.IGNORECASE | re.DOTALL,
)


def split_sql(sql: str, separator: str = ";") -> list[str]:
    """Split top-level statements or columns while preserving source text."""
    parts = []
    first = depth = 0
    for index, char in enumerate(sql_code_mask(sql)):
        match char:
            case "(":
                depth += 1
            case ")":
                depth -= 1
        if char == separator and depth == 0:
            parts.append(sql[first:index])
            first = index + 1
    parts.append(sql[first:])
    return parts


def convert_placeholders(sql: str, values: Values) -> tuple[str, tuple]:
    """Convert Molecule's numbered placeholders to SQLite bind order."""
    positions: list[int] = []
    has_question = False

    def parameter(match: re.Match[str]) -> str:
        positions.append(int(match[1]))
        return "?"

    def rewrite(span: str) -> str:
        nonlocal has_question
        has_question = has_question or "?" in span
        return _PARAMETER.sub(parameter, span)

    converted = rewrite_sql_code(sql, rewrite)
    if not positions:
        return sql, tuple(values) if has_question else ()
    if has_question:
        raise ValueError("Use either $N or ? placeholders in one statement")
    if min(positions) < 1 or max(positions) != len(values):
        raise ValueError(
            "Numbered SQL placeholders do not match the supplied parameters"
        )
    return converted, tuple(values[position - 1] for position in positions)


def translate_ddl(sql: str) -> str:
    """Translate the PostgreSQL DDL used by the initial resource migrations."""

    def rewrite(span: str) -> str:
        span = re.sub(
            r"\bDEFAULT\s+current_timestamp\b|\bnow\(\)",
            lambda match: (
                ("DEFAULT " if match[0].lower().startswith("default") else "")
                + "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))"
            ),
            span,
            flags=re.IGNORECASE,
        )
        span = re.sub(
            r"\bDEFAULT\s+gen_random_uuid\(\)",
            "DEFAULT (molecule_uuid())",
            span,
            flags=re.IGNORECASE,
        )
        # SQLite uses its default index method for the translated column.
        return _POSTGRES_CAST.sub("", _INDEX_ACCESS.sub("", span))

    return rewrite_sql_code(sql, rewrite)


def _value(value):
    if isinstance(value, datetime):
        return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"))
    return value


class _SQLiteConnection(DriverConnection):
    def __init__(self, driver: aiosqlite.Connection) -> None:
        self.driver = driver

    def in_transaction(self) -> bool:
        return self.driver.in_transaction

    async def query(self, text: str, values: Values) -> QueryResult:
        if text.startswith("SELECT ") and text.endswith(" FOR UPDATE"):
            # BEGIN IMMEDIATE already holds the write lock for this transaction.
            text = text.removesuffix(" FOR UPDATE")
        text, bound = convert_placeholders(text, values)
        async with self.driver.execute(text, tuple(map(_value, bound))) as cursor:
            rows = (
                [dict(row) for row in await cursor.fetchall()]
                if cursor.description
                else []
            )
            fields = tuple(Field(column[0]) for column in cursor.description or ())
            row_count = len(rows) if cursor.description else max(cursor.rowcount, 0)
            return QueryResult(rows, row_count, fields)

    async def _execute(self, sql: str) -> None:
        async with self.driver.execute(sql):
            pass

    async def _migrate_statement(self, statement: str) -> None:
        if match := _CONDITIONAL_COLUMN.match(statement):
            table, column = (
                name[1:-1].replace('""', '"') if name.startswith('"') else name
                for name in match.group("table", "column")
            )
            async with self.driver.execute(
                "SELECT count(*), max(name = ? COLLATE NOCASE) FROM pragma_table_info(?)",
                (column, table),
            ) as cursor:
                fields = await cursor.fetchone()
                adding = match.group("add_guard") is not None
                if fields and fields[0] and bool(fields[1]) == adding:
                    return
            start, end = match.span("add_guard" if adding else "drop_guard")
            statement = statement[:start] + statement[end:]
        await self._execute(statement)

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[None]:
        nested = self.driver.in_transaction
        savepoint = f"molecule_{uuid4().hex}" if nested else None
        await self._execute(f"SAVEPOINT {savepoint}" if nested else "BEGIN IMMEDIATE")
        try:
            yield
            await self._execute(
                f"RELEASE SAVEPOINT {savepoint}" if nested else "COMMIT"
            )
        except BaseException:
            if self.driver.in_transaction:
                if nested:
                    await self._execute(f"ROLLBACK TO SAVEPOINT {savepoint}")
                    await self._execute(f"RELEASE SAVEPOINT {savepoint}")
                else:
                    await self.driver.rollback()
            raise

    async def migrate(self, scripts: Sequence[str]) -> None:
        for script in scripts:
            script = translate_ddl(migration_body(script))
            start = 0
            for end in (match.end() for match in re.finditer(";", script)):
                statement = script[start:end]
                if sqlite3.complete_statement(statement):
                    await self._migrate_statement(statement)
                    start = end
            if script[start:].strip():
                await self._migrate_statement(script[start:])


@dataclass(frozen=True)
class SQLiteConfig:
    """Options for opening a SQLite file or a pool-owned memory database."""

    path: str | None = None
    wal_mode: bool = True
    foreign_keys: bool = True


class SQLitePool(SqlPool):
    """Serialize use of one SQLite connection, including in-memory databases."""

    provider = "sqlite"
    secret_definitions = (
        SecretDefinition(
            "SQLITE_PATH",
            "SQLite database path — Filesystem path of the SQLite database file (created on first run).",
            required=False,
            example="./data/app.db",
            default="./data/app.db",
        ),
    )

    def __init__(
        self,
        path: str = "./data/app.db",
        *,
        wal_mode: bool = True,
        foreign_keys: bool = True,
        on_failure: FailureSink | None = None,
    ) -> None:
        super().__init__(on_failure)
        self.path = path
        self._wal_mode = wal_mode
        self._foreign_keys = foreign_keys
        self._lock = asyncio.Lock()
        self._driver: aiosqlite.Connection | None = None
        self._waiting = 0
        self._closed = False

    async def open(self) -> None:
        """Open the configured file and apply the database bond pragmas."""
        async with self._lock:
            await self._open_driver()
            self._closed = False

    async def _open_driver(self) -> None:
        if self._driver is not None:
            return
        file_database = self.path not in (":memory:", "")
        if file_database:
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        driver = await aiosqlite.connect(self.path, isolation_level=None)
        driver.row_factory = sqlite3.Row
        connection = _SQLiteConnection(driver)
        try:
            await connection.query("PRAGMA busy_timeout = 5000", ())
            foreign_keys = "ON" if self._foreign_keys else "OFF"
            await connection.query(f"PRAGMA foreign_keys = {foreign_keys}", ())
            if file_database and self._wal_mode:
                await connection.query("PRAGMA journal_mode = WAL", ())
            await driver.create_function("molecule_uuid", 0, lambda: str(uuid4()))
        except BaseException:
            await driver.close()
            raise
        self._driver = driver

    async def close(self) -> None:
        """Close the SQLite connection after any current lease finishes."""
        async with self._lock:
            self._closed = True
            if self._driver is not None:
                driver, self._driver = self._driver, None
                await driver.close()

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        self._waiting += 1
        try:
            async with asyncio.timeout(_QUEUE_WAIT_SECONDS):
                await self._lock.acquire()
        except TimeoutError:
            raise TimeoutError("Timed out waiting for a SQLite connection") from None
        finally:
            self._waiting -= 1
        try:
            if self._closed:
                raise RuntimeError("The SQLite pool is closed")
            await self._open_driver()
            driver = self._driver
            assert driver is not None
            try:
                yield _SQLiteConnection(driver)
            finally:
                if driver.in_transaction:
                    try:
                        await driver.rollback()
                    except Exception as rollback_error:
                        self._driver = None
                        self._closed = True
                        try:
                            await driver.close()
                        except Exception as close_error:
                            raise ExceptionGroup(
                                "SQLite rollback and close failed",
                                [rollback_error, close_error],
                            ) from close_error
                        raise
        finally:
            self._lock.release()

    def stats(self) -> PoolStatistics:
        return {
            "total": int(self._driver is not None),
            "idle": int(self._driver is not None and not self._lock.locked()),
            "waiting": self._waiting,
        }

    @property
    def sql_capabilities(self) -> SqlCapabilities:
        if self._foreign_keys:
            return SQL_CAPABILITIES
        return {
            **SQL_CAPABILITIES,
            "fk-referential-action": {
                "support": "unsupported",
                "note": "This pool was configured with foreign key enforcement disabled.",
            },
        }


def create_pool(config: SQLiteConfig | None = None) -> SQLitePool:
    """Build a lazy SQLite pool using explicit options before the environment."""
    options = config or SQLiteConfig()
    path = (
        os.getenv("SQLITE_PATH", "./data/app.db")
        if options.path is None
        else options.path
    )
    return SQLitePool(
        path, wal_mode=options.wal_mode, foreign_keys=options.foreign_keys
    )
