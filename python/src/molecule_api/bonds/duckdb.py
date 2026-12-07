"""Serialized DuckDB connection, transactions, and compatible DDL migrations."""

import asyncio
import json
import math
import os
import re
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from uuid import UUID

import duckdb

from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.bonds.sqlite import rewrite_sql_code, sql_code_mask
from molecule_api.database import Field, QueryResult, Row, Values

_REF_ACTION = re.compile(
    r"\bON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+(?:NULL|DEFAULT))\b", re.IGNORECASE
)
_INDEX = re.compile(r"^\s*CREATE\s+(?P<unique>UNIQUE\s+)?INDEX\b", re.IGNORECASE)
_TRANSACTION = re.compile(
    r"^\s*(?:BEGIN|START\s+TRANSACTION|END|COMMIT|ROLLBACK|ABORT)\b", re.IGNORECASE
)
_BEGIN = re.compile(
    r"^\s*(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)\s*$", re.IGNORECASE
)
_COMMIT = re.compile(
    r"^\s*(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?\s*$", re.IGNORECASE
)
_MUTATIONS = {"INSERT", "UPDATE", "DELETE", "MERGE"}
_LEDGER = "_molecule_migrations"


class UnsupportedDuckDbSchema(ValueError):
    """A migration requires semantics DuckDB does not support."""


def _split(text: str, separator: str) -> list[str]:
    parts = []
    first = depth = 0
    for index, char in enumerate(sql_code_mask(text)):
        match char:
            case "(":
                depth += 1
            case ")":
                depth -= 1
        if char == separator and depth == 0:
            parts.append(text[first:index])
            first = index + 1
    parts.append(text[first:])
    return parts


def _index_ddl(sql: str) -> str:
    mask = sql_code_mask(sql)
    if not (index := _INDEX.match(mask)):
        return sql
    first = mask.find("(", index.end())
    if first < 0:
        return sql
    depth = 1
    last = first + 1
    while last < len(mask):
        if mask[last] == "(":
            depth += 1
        elif mask[last] == ")":
            depth -= 1
            if depth == 0:
                break
        last += 1
    if depth:
        return sql
    prefix = rewrite_sql_code(
        sql[:first],
        lambda span: re.sub(r"\bUSING\s+\w+\s*$", "", span, flags=re.IGNORECASE),
    )
    columns = sql[first + 1 : last]
    tail = mask[last + 1 :]
    if not tail.strip():
        return prefix + sql[first:]
    predicate = re.match(r"\s*WHERE\b", tail, flags=re.IGNORECASE)
    if not predicate:
        raise UnsupportedDuckDbSchema(
            "DuckDB does not support the options on this index"
        )
    if index["unique"]:
        condition = sql[last + 1 + predicate.end() :].strip()
        # A newline keeps end-of-line comments in the source predicate scoped.
        columns = ", ".join(
            f"(CASE WHEN ({condition}\n) THEN ({column.strip()}\n) END)"
            for column in _split(columns, ",")
        )
    return f"{prefix}({columns})"


def translate_ddl(sql: str) -> list[str]:
    """Map PostgreSQL index and JSON syntax without changing SQL results."""
    if _REF_ACTION.search(sql_code_mask(sql)):
        raise UnsupportedDuckDbSchema(
            "DuckDB does not support cascading, nulling, or defaulting foreign-key actions"
        )
    statements = [
        statement for statement in _split(sql, ";") if sql_code_mask(statement).strip()
    ]
    if (
        statements
        and _BEGIN.fullmatch(sql_code_mask(statements[0]))
        and _COMMIT.fullmatch(sql_code_mask(statements[-1]))
    ):
        statements = statements[1:-1]
    if any(_TRANSACTION.match(sql_code_mask(statement)) for statement in statements):
        raise UnsupportedDuckDbSchema("DuckDB migrations must run as one transaction")
    return [
        rewrite_sql_code(
            _index_ddl(statement),
            lambda span: re.sub(
                r"(?<![\w$])jsonb(?![\w$])", "JSON", span, flags=re.IGNORECASE
            ),
        )
        for statement in statements
    ]


async def _driver_call[T](operation: Callable[[], T]) -> T:
    task = asyncio.create_task(asyncio.to_thread(operation))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Keep the lease until native work has stopped touching the connection.
        await asyncio.gather(task, return_exceptions=True)
        raise


def _bind(value: object) -> object:
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"))
    return value


def _column(value: object, dtype: object) -> object:
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, str) and str(dtype) == "JSON":
        return json.loads(value)
    return value


class _DuckDbConnection(DriverConnection):
    def __init__(self, driver: duckdb.DuckDBPyConnection, *, redact: bool) -> None:
        self._driver = driver
        self._redact = redact
        self._in_transaction = False

    def _run(self, text: str, values: Values = ()) -> QueryResult:
        try:
            statements = self._driver.extract_statements(text)
            if not statements:
                return QueryResult([], None)
            if values and len(statements) != 1:
                raise ValueError("DuckDB bound queries require exactly one statement")
            result = self._driver.execute(text, [_bind(value) for value in values])
            statement = statements[-1]
            description = result.description or []
            raw = result.fetchall()
            if statement.type.name in _MUTATIONS and not re.search(
                r"\bRETURNING\b", sql_code_mask(statement.query), flags=re.IGNORECASE
            ):
                return QueryResult([], int(raw[0][0]) if raw else 0)
            if (
                statement.type.name not in _MUTATIONS | {"SELECT"}
                and not raw
                and [item[0] for item in description] == ["Count"]
            ):
                return QueryResult([], None)
            rows: list[Row] = [
                {
                    str(item[0]): _column(value, item[1])
                    for item, value in zip(description, row, strict=True)
                }
                for row in raw
            ]
            return QueryResult(
                rows, len(rows), tuple(Field(str(item[0])) for item in description)
            )
        except duckdb.Error as error:
            if self._redact:
                raise RuntimeError(
                    f"MotherDuck query failed ({type(error).__name__})"
                ) from None
            raise

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        return await _driver_call(lambda: self._run(text, values))

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[None]:
        if self._in_transaction:
            raise RuntimeError(
                "DuckDB does not support nested savepoints. Use the active transaction."
            )
        self._in_transaction = True
        try:
            await self.query("BEGIN TRANSACTION")
            yield
            await self.query("COMMIT")
        except BaseException:
            with suppress(duckdb.Error, RuntimeError):
                await self.query("ROLLBACK")
            raise
        finally:
            self._in_transaction = False

    async def migrate(self, scripts: Sequence[str]) -> None:
        for script in scripts:
            for statement in translate_ddl(script):
                await self.query(statement)


class DuckDbPool(SqlPool):
    """Lease one real DuckDB connection at a time, including across awaits."""

    provider = "duckdb"

    def __init__(
        self,
        path: str | None = None,
        *,
        memory_limit: str | None = None,
        threads: int | None = None,
        read_only: bool = False,
        config: Mapping[str, str] | None = None,
        acquire_timeout_ms: float = 30_000,
        on_failure: FailureSink | None = None,
    ) -> None:
        super().__init__(on_failure)
        if not math.isfinite(acquire_timeout_ms) or acquire_timeout_ms <= 0:
            raise ValueError("DuckDB acquisition timeout must be positive and finite")
        self._path = path
        self._memory_limit = memory_limit
        self._threads = threads
        self._read_only = read_only
        self._config = dict(config or {})
        self._acquire_seconds = acquire_timeout_ms / 1000
        self._lock = asyncio.Lock()
        self._connection: duckdb.DuckDBPyConnection | None = None

    def _configuration(self) -> tuple[str, dict[str, str]]:
        path = (
            self._path
            if self._path is not None
            else os.getenv("DUCKDB_PATH", "./data/app.duckdb")
        )
        if not path:
            raise ValueError("DuckDB requires a database path or :memory:")
        memory = (
            self._memory_limit
            if self._memory_limit is not None
            else os.getenv("DUCKDB_MEMORY_LIMIT")
        )
        threads = (
            self._threads
            if self._threads is not None
            else int(os.getenv("DUCKDB_THREADS") or "4")
        )
        if threads <= 0:
            raise ValueError("DuckDB threads must be positive")
        config = {"threads": str(threads)}
        if memory:
            config["memory_limit"] = memory
        config.update(self._config)
        return path, config

    def _open(self) -> None:
        if self._connection is not None:
            return
        path, config = self._configuration()
        if (
            path != ":memory:"
            and not path.startswith(("md:", "motherduck:"))
            and not self._read_only
        ):
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        try:
            self._connection = duckdb.connect(
                path, read_only=self._read_only, config={**config}
            )
        except duckdb.Error as error:
            if self.provider == "motherduck":
                raise RuntimeError(
                    f"MotherDuck connection failed ({type(error).__name__})"
                ) from None
            raise

    async def open(self) -> None:
        async with self._lock:
            await _driver_call(self._open)

    async def close(self) -> None:
        async with self._lock:
            if self._connection is not None:
                connection, self._connection = self._connection, None
                await _driver_call(connection.close)

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        if self._transaction.get() is not None:
            raise RuntimeError(
                "Use the active DuckDB transaction instead of leasing another connection"
            )
        await asyncio.wait_for(self._lock.acquire(), timeout=self._acquire_seconds)
        try:
            await _driver_call(self._open)
            connection = self._connection
            if connection is None:
                raise RuntimeError("DuckDB connection was not opened")
            yield _DuckDbConnection(connection, redact=self.provider == "motherduck")
        finally:
            self._lock.release()

    async def apply_migrations(self, directory: Path, *, namespace: str = "") -> None:
        """Apply each SQL file and record it in the TypeScript-compatible ledger."""
        scripts = sorted(directory.glob("*.sql"))
        if not scripts:
            return
        await self.query(
            f'CREATE TABLE IF NOT EXISTS "{_LEDGER}" ("file" VARCHAR PRIMARY KEY, "applied_at" TIMESTAMPTZ NOT NULL DEFAULT now(), "namespace" VARCHAR)'
        )
        for script in scripts:
            key = f"{namespace}/{script.name}" if namespace else script.name
            async with self.transaction() as lease:
                previous = await lease.query(
                    f'SELECT "file" FROM "{_LEDGER}" WHERE "file" = $1', (key,)
                )
                if previous.rows:
                    continue
                await lease.driver.migrate([script.read_text(encoding="utf-8")])
                await lease.query(
                    f'INSERT INTO "{_LEDGER}" ("file", "namespace") VALUES ($1, $2)',
                    (key, namespace or None),
                )
