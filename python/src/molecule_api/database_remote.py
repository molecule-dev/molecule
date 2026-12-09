"""Database inspection and parameterized queries on application-approved targets."""

import asyncio
import math
import re
import sqlite3
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Literal, NotRequired, Protocol, TypedDict

import aiosqlite

from molecule_api.bonds.sqlite import sql_code_mask

type RemoteDbType = Literal["sqlite", "postgresql", "mysql"]
type RemoteDbErrorCode = Literal[
    "connection-failed",
    "driver-not-installed",
    "invalid-config",
    "not-connected",
    "query-failed",
    "readonly-violation",
    "refused-target",
    "table-not-found",
    "timeout",
    "unsupported-type",
]
_READ = {
    "SELECT",
    "WITH",
    "EXPLAIN",
    "SHOW",
    "DESCRIBE",
    "DESC",
    "PRAGMA",
    "VALUES",
    "TABLE",
}
_INSPECTION_PRAGMAS = {
    "table_info",
    "table_xinfo",
    "index_info",
    "index_xinfo",
    "index_list",
    "foreign_key_list",
}


class RemoteDbError(RuntimeError):
    def __init__(self, code: RemoteDbErrorCode, message: str) -> None:
        self.code = code
        super().__init__(message)


class RemoteDbConnection(TypedDict):
    url: str
    type: RemoteDbType
    readonly: NotRequired[bool]
    poolSize: NotRequired[int]


class RunQueryOptions(TypedDict, total=False):
    timeoutMs: float
    maxRows: int


class QueryColumn(TypedDict):
    name: str
    dataType: NotRequired[str]


class RemoteQueryResult(TypedDict):
    columns: list[QueryColumn]
    rows: list[dict[str, object]]
    rowCount: int
    executionTimeMs: float
    truncated: NotRequired[bool]


class SchemaInfo(TypedDict):
    name: str


class TableInfo(TypedDict):
    schema: str
    name: str
    type: Literal["table", "view"]


class ColumnSchema(TypedDict):
    name: str
    dataType: str
    nullable: bool
    primaryKey: bool
    defaultValue: NotRequired[str]


class IndexSchema(TypedDict):
    name: str
    unique: bool
    columns: list[str]


class ForeignKeySchema(TypedDict):
    name: str
    columns: list[str]
    referencedTable: str
    referencedColumns: list[str]
    referencedSchema: NotRequired[str]


class TableSchema(TypedDict):
    schema: str
    name: str
    columns: list[ColumnSchema]
    indexes: list[IndexSchema]
    foreignKeys: list[ForeignKeySchema]


class RemoteDb(Protocol):
    type: RemoteDbType
    readonly: bool

    async def list_schemas(self) -> list[SchemaInfo]: ...
    async def list_tables(self, schema: str | None = None) -> list[TableInfo]: ...
    async def describe_table(
        self, schema_name: str, table_name: str
    ) -> TableSchema: ...
    async def run_query(
        self,
        sql: str,
        params: Sequence[object] = (),
        options: RunQueryOptions | None = None,
    ) -> RemoteQueryResult: ...
    async def disconnect(self) -> None: ...


def is_mutating(sql: str) -> bool:
    code = sql_code_mask(sql).lstrip()
    verb = re.match(r"[A-Za-z_]+", code)
    return verb is not None and verb[0].upper() not in _READ


def sqlite_file_within(url: str, roots: Sequence[str | Path]) -> str:
    if url == ":memory:":
        return url
    if url.startswith("file:"):
        raise RemoteDbError(
            "invalid-config", "Provide a SQLite filesystem path without URI options."
        )
    try:
        file = Path(url).resolve()
        if any(file.is_relative_to(Path(root).resolve()) for root in roots):
            return str(file)
    except (OSError, RuntimeError, ValueError):
        pass
    raise RemoteDbError(
        "invalid-config", "The SQLite file must be inside an allowed SQLite directory."
    )


def _limits(options: RunQueryOptions | None) -> tuple[float, int]:
    options = options or {}
    timeout = options.get("timeoutMs", 30_000)
    limit = options.get("maxRows", 1_000)
    if not math.isfinite(timeout) or timeout <= 0 or timeout > 2**31 - 1:
        raise RemoteDbError(
            "invalid-config",
            "Query timeout must be positive and finite in milliseconds.",
        )
    if type(limit) is not int or not 0 <= limit < 2**31 - 1:
        raise RemoteDbError(
            "invalid-config", "Query row limit must be a nonnegative integer."
        )
    return timeout, limit


class SQLiteRemoteDb:
    type: RemoteDbType = "sqlite"

    def __init__(self, driver: aiosqlite.Connection, readonly: bool) -> None:
        self.readonly = readonly
        self._driver = driver
        self._lock = asyncio.Lock()
        self._connected = True

    def _ensure_connected(self) -> None:
        if not self._connected:
            raise RemoteDbError(
                "not-connected", "The remote database was disconnected."
            )

    async def run_query(
        self,
        sql: str,
        params: Sequence[object] = (),
        options: RunQueryOptions | None = None,
    ) -> RemoteQueryResult:
        timeout, limit = _limits(options)
        async with self._lock:
            self._ensure_connected()
            if self.readonly and is_mutating(sql):
                raise RemoteDbError(
                    "readonly-violation",
                    "The read-only SQLite connection rejected a mutation.",
                )
            started = time.monotonic()
            deadline = started + timeout / 1000
            try:
                await self._driver.set_progress_handler(
                    lambda: int(time.monotonic() > deadline), 500
                )
                async with self._driver.execute(sql, params) as cursor:
                    rows = (
                        list(await cursor.fetchmany(limit + 1))
                        if cursor.description
                        else []
                    )
                    returned = [dict(row) for row in rows[:limit]]
                    result: RemoteQueryResult = {
                        "columns": [
                            {"name": item[0]} for item in cursor.description or ()
                        ],
                        "rows": returned,
                        "rowCount": len(returned)
                        if cursor.description
                        else max(0, cursor.rowcount),
                        "executionTimeMs": (time.monotonic() - started) * 1000,
                    }
                    if len(rows) > limit:
                        result["truncated"] = True
                    return result
            except sqlite3.Error as error:
                code = (
                    error.sqlite_errorcode
                    if hasattr(error, "sqlite_errorcode")
                    else None
                )
                if code == sqlite3.SQLITE_INTERRUPT:
                    raise RemoteDbError(
                        "timeout",
                        "SQLite stopped a query after its execution deadline.",
                    ) from None
                if self.readonly and code in (
                    sqlite3.SQLITE_READONLY,
                    sqlite3.SQLITE_AUTH,
                ):
                    raise RemoteDbError(
                        "readonly-violation",
                        "The read-only SQLite connection rejected a mutation.",
                    ) from None
                raise RemoteDbError(
                    "query-failed", "SQLite could not execute the query."
                ) from None
            finally:
                await self._driver.set_progress_handler(lambda: 0, 0)

    async def list_schemas(self) -> list[SchemaInfo]:
        self._ensure_connected()
        return [{"name": "main"}]

    async def list_tables(self, schema: str | None = None) -> list[TableInfo]:
        result = await self.run_query(
            "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name"
        )
        return [
            {
                "schema": "main",
                "name": str(row["name"]),
                "type": "view" if row["type"] == "view" else "table",
            }
            for row in result["rows"]
        ]

    async def describe_table(self, schema_name: str, table_name: str) -> TableSchema:
        exists = await self.run_query(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?",
            [table_name],
        )
        if not exists["rows"]:
            raise RemoteDbError(
                "table-not-found", "The SQLite table or view was not found."
            )
        columns: list[ColumnSchema] = []
        for row in (
            await self.run_query(
                "SELECT * FROM pragma_table_info(?) ORDER BY cid", [table_name]
            )
        )["rows"]:
            column: ColumnSchema = {
                "name": str(row["name"]),
                "dataType": str(row["type"] or ""),
                "nullable": not row["notnull"],
                "primaryKey": bool(row["pk"]),
            }
            if row["dflt_value"] is not None:
                column["defaultValue"] = str(row["dflt_value"])
            columns.append(column)
        indexes: list[IndexSchema] = []
        for row in (
            await self.run_query(
                "SELECT * FROM pragma_index_list(?) ORDER BY seq", [table_name]
            )
        )["rows"]:
            entries = await self.run_query(
                "SELECT name FROM pragma_index_info(?) ORDER BY seqno", [row["name"]]
            )
            indexes.append(
                {
                    "name": str(row["name"]),
                    "unique": bool(row["unique"]),
                    "columns": [str(entry["name"]) for entry in entries["rows"]],
                }
            )
        foreign: dict[str, ForeignKeySchema] = {}
        for row in (
            await self.run_query(
                "SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq",
                [table_name],
            )
        )["rows"]:
            name = f"fk_{row['id']}"
            constraint = foreign.setdefault(
                name,
                {
                    "name": name,
                    "columns": [],
                    "referencedTable": str(row["table"]),
                    "referencedColumns": [],
                },
            )
            constraint["columns"].append(str(row["from"]))
            constraint["referencedColumns"].append(str(row["to"]))
        return {
            "schema": "main",
            "name": table_name,
            "columns": columns,
            "indexes": indexes,
            "foreignKeys": list(foreign.values()),
        }

    async def disconnect(self) -> None:
        async with self._lock:
            if self._connected:
                self._connected = False
                await self._driver.close()


async def connect_remote(
    connection: RemoteDbConnection,
    *,
    sqlite_roots: Sequence[str | Path] = (),
    allow_private_networks: bool = False,
) -> RemoteDb:
    """Connect to a database allowed by the application's deployment configuration."""
    if not (url := connection.get("url")):
        raise RemoteDbError(
            "invalid-config", "A remote database URL or path is required."
        )
    if connection.get("type") == "postgresql":
        try:
            from molecule_api.bonds.remote_postgresql import connect_postgresql
        except ImportError:
            raise RemoteDbError(
                "driver-not-installed", "Install the remote PostgreSQL database extra."
            ) from None
        return await connect_postgresql(
            connection, allow_private_networks=allow_private_networks
        )
    if connection.get("type") == "mysql":
        try:
            from molecule_api.bonds.remote_mysql import connect_mysql
        except ImportError:
            raise RemoteDbError(
                "driver-not-installed", "Install the remote MySQL database extra."
            ) from None
        return await connect_mysql(
            connection, allow_private_networks=allow_private_networks
        )
    if connection.get("type") != "sqlite":
        raise RemoteDbError(
            "unsupported-type", "This remote database engine is unavailable."
        )
    file = sqlite_file_within(url, sqlite_roots)
    readonly = connection.get("readonly", False)
    address = (
        Path(file).as_uri() + "?mode=ro" if readonly and file != ":memory:" else file
    )
    try:
        driver = await aiosqlite.connect(
            address, uri=address.startswith("file:"), isolation_level=None
        )
    except (sqlite3.Error, OSError, ValueError):
        raise RemoteDbError(
            "connection-failed", "SQLite could not open the database file."
        ) from None
    driver.row_factory = sqlite3.Row

    def authorize(operation, name, value, database, source):
        if operation in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH):
            return sqlite3.SQLITE_DENY
        if (
            operation == sqlite3.SQLITE_FUNCTION
            and (value or "").lower() == "load_extension"
        ):
            return sqlite3.SQLITE_DENY
        if (
            readonly
            and operation == sqlite3.SQLITE_PRAGMA
            and name not in _INSPECTION_PRAGMAS
        ):
            return sqlite3.SQLITE_DENY
        return sqlite3.SQLITE_OK

    try:
        if readonly:
            await driver.execute("PRAGMA query_only=ON")
        await driver.set_authorizer(authorize)
    except BaseException:
        await driver.close()
        raise
    return SQLiteRemoteDb(driver, readonly)
