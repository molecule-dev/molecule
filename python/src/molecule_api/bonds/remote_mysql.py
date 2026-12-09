"""Pinned MySQL connections with schema inspection and bounded queries."""

import asyncio
import json
import math
import socket
import ssl
import time
from collections.abc import Callable, Sequence
from urllib.parse import parse_qsl, unquote, urlsplit

import pymysql

from molecule_api.bonds.mysql import _bound
from molecule_api.bonds.remote_target import approved_address
from molecule_api.database_remote import (
    ColumnSchema,
    ForeignKeySchema,
    IndexSchema,
    QueryColumn,
    RemoteDbConnection,
    RemoteDbError,
    RemoteDbType,
    RemoteQueryResult,
    RunQueryOptions,
    SchemaInfo,
    TableInfo,
    TableSchema,
    _limits,
    is_mutating,
)


async def _work[T](fn: Callable[[], T]) -> T:
    task = asyncio.create_task(asyncio.to_thread(fn))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.gather(task, return_exceptions=True)
        raise


def _tls(options: list[tuple[str, str]]) -> ssl.SSLContext | None:
    if not options or options == [("ssl", "false")]:
        return None
    if len(options) != 1 or options[0][0] != "ssl":
        raise ValueError("Unsupported MySQL options")
    value = options[0][1]
    if value == "true":
        return ssl.create_default_context()
    config = json.loads(value)
    if not isinstance(config, dict) or set(config) - {"ca", "rejectUnauthorized"}:
        raise ValueError("Unsupported MySQL TLS options")
    ca = config.get("ca")
    if (ca is not None and not isinstance(ca, str)) or type(
        config.get("rejectUnauthorized", True)
    ) is not bool:
        raise ValueError("Invalid MySQL TLS options")
    context = ssl.create_default_context(cadata=ca)
    if config.get("rejectUnauthorized") is False:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    return context


class MySqlRemoteDb:
    type: RemoteDbType = "mysql"

    def __init__(
        self,
        opener: Callable[[], pymysql.Connection],
        initial: pymysql.Connection,
        database: str,
        size: int,
        readonly: bool,
    ) -> None:
        self.readonly = readonly
        self._opener = opener
        self._database = database
        self._size = size
        self._semaphore = asyncio.Semaphore(size)
        self._idle = [initial]
        self._connected = True

    def _query(
        self,
        connection: pymysql.Connection,
        sql: str,
        params: Sequence[object],
        timeout: float,
        limit: int,
    ) -> RemoteQueryResult:
        started = time.monotonic()
        connection._read_timeout = timeout / 1000
        try:
            with connection.cursor(pymysql.cursors.DictCursor) as cursor:
                cursor.execute(
                    "SET SESSION MAX_EXECUTION_TIME = %s",
                    (max(1, math.floor(timeout)),),
                )
                if self.readonly:
                    cursor.execute("START TRANSACTION READ ONLY")
                statement, bound = _bound(sql, params)
                cursor.execute(statement, bound or None)
                columns: list[QueryColumn] = [
                    {"name": part[0], "dataType": str(part[1])}
                    for part in cursor.description or ()
                ]
                rows = list(cursor.fetchmany(limit + 1)) if columns else []
                result: RemoteQueryResult = {
                    "columns": columns,
                    "rows": rows[:limit],
                    "rowCount": min(len(rows), limit) if columns else max(0, cursor.rowcount),
                    "executionTimeMs": (time.monotonic() - started) * 1000,
                }
                if len(rows) > limit:
                    result["truncated"] = True
                if self.readonly:
                    connection.commit()
                return result
        except (pymysql.MySQLError, OSError, ValueError) as error:
            if connection.open:
                try:
                    if self.readonly:
                        connection.rollback()
                except pymysql.MySQLError:
                    connection.close()
            errno = (
                error.args[0] if error.args and isinstance(error.args[0], int) else None
            )
            if isinstance(error, TimeoutError) or errno in {1205, 2013, 3024}:
                raise RemoteDbError(
                    "timeout", "MySQL stopped a query after its execution deadline."
                ) from None
            if self.readonly and errno == 1792:
                raise RemoteDbError(
                    "readonly-violation",
                    "The read-only MySQL connection rejected a mutation.",
                ) from None
            raise RemoteDbError(
                "query-failed", "MySQL could not execute the query."
            ) from None

    async def run_query(
        self,
        sql: str,
        params: Sequence[object] = (),
        options: RunQueryOptions | None = None,
    ) -> RemoteQueryResult:
        if not self._connected:
            raise RemoteDbError(
                "not-connected", "The remote database was disconnected."
            )
        timeout, limit = _limits(options)
        if self.readonly and is_mutating(sql):
            raise RemoteDbError(
                "readonly-violation",
                "The read-only MySQL connection rejected a mutation.",
            )
        try:
            await asyncio.wait_for(self._semaphore.acquire(), timeout=timeout / 1000)
        except TimeoutError:
            raise RemoteDbError(
                "timeout", "MySQL did not acquire a query connection in time."
            ) from None
        connection = None
        try:
            if not self._connected:
                raise RemoteDbError(
                    "not-connected", "The remote database was disconnected."
                )
            connection = self._idle.pop() if self._idle else await _work(self._opener)
            return await _work(
                lambda: self._query(connection, sql, params, timeout, limit)
            )
        finally:
            if connection is not None and connection.open:
                self._idle.append(connection)
            self._semaphore.release()

    async def list_schemas(self) -> list[SchemaInfo]:
        result = await self.run_query(
            "SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') ORDER BY SCHEMA_NAME"
        )
        return [{"name": str(row["name"])} for row in result["rows"]]

    async def list_tables(self, schema: str | None = None) -> list[TableInfo]:
        result = await self.run_query(
            "SELECT TABLE_SCHEMA AS schema_name, TABLE_NAME AS name, TABLE_TYPE AS kind FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
            (schema or self._database,),
        )
        return [
            {
                "schema": str(row["schema_name"]),
                "name": str(row["name"]),
                "type": "view" if row["kind"] == "VIEW" else "table",
            }
            for row in result["rows"]
        ]

    async def describe_table(self, schema_name: str, table_name: str) -> TableSchema:
        coordinates = (schema_name, table_name)
        columns = await self.run_query(
            """
            SELECT COLUMN_NAME AS name, COLUMN_TYPE AS data_type, IS_NULLABLE AS nullable,
                   COLUMN_KEY AS key_type, COLUMN_DEFAULT AS default_value
            FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION
        """,
            coordinates,
        )
        if not columns["rows"]:
            raise RemoteDbError(
                "table-not-found", "The MySQL table or view was not found."
            )
        declared: list[ColumnSchema] = []
        for row in columns["rows"]:
            column: ColumnSchema = {
                "name": str(row["name"]),
                "dataType": str(row["data_type"]),
                "nullable": row["nullable"] == "YES",
                "primaryKey": row["key_type"] == "PRI",
            }
            if row["default_value"] is not None:
                column["defaultValue"] = str(row["default_value"])
            declared.append(column)
        indexes = await self.run_query(
            """
            SELECT INDEX_NAME AS name, COLUMN_NAME AS column_name, NON_UNIQUE AS non_unique
            FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX
        """,
            coordinates,
        )
        indexes_by_name: dict[str, IndexSchema] = {}
        for row in indexes["rows"]:
            name = str(row["name"])
            entry = indexes_by_name.setdefault(
                name, {"name": name, "unique": not row["non_unique"], "columns": []}
            )
            if row["column_name"] is not None:
                entry["columns"].append(str(row["column_name"]))
        references = await self.run_query(
            """
            SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS local_column,
                   REFERENCED_TABLE_SCHEMA AS remote_schema, REFERENCED_TABLE_NAME AS remote_table,
                   REFERENCED_COLUMN_NAME AS remote_column
            FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
              AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION
        """,
            coordinates,
        )
        constraints: dict[str, ForeignKeySchema] = {}
        for row in references["rows"]:
            name = str(row["name"])
            constraint = constraints.setdefault(
                name,
                {
                    "name": name,
                    "columns": [],
                    "referencedSchema": str(row["remote_schema"]),
                    "referencedTable": str(row["remote_table"]),
                    "referencedColumns": [],
                },
            )
            constraint["columns"].append(str(row["local_column"]))
            constraint["referencedColumns"].append(str(row["remote_column"]))
        return {
            "schema": schema_name,
            "name": table_name,
            "columns": declared,
            "indexes": list(indexes_by_name.values()),
            "foreignKeys": list(constraints.values()),
        }

    async def disconnect(self) -> None:
        if not self._connected:
            return
        self._connected = False
        permits = 0
        try:
            for _ in range(self._size):
                await self._semaphore.acquire()
                permits += 1
            while self._idle:
                await _work(self._idle.pop().close)
        finally:
            for _ in range(permits):
                self._semaphore.release()


async def connect_mysql(
    connection: RemoteDbConnection, *, allow_private_networks: bool
) -> MySqlRemoteDb:
    size = connection.get("poolSize", 4)
    if type(size) is not int or not 1 <= size <= 64:
        raise RemoteDbError(
            "invalid-config", "MySQL pool size must be an integer from 1 to 64."
        )
    try:
        parts = urlsplit(connection["url"])
        host = parts.hostname
        port = parts.port if parts.port is not None else 3306
        database = unquote(parts.path.removeprefix("/"))
        if (
            parts.scheme not in {"mysql", "mariadb"}
            or not host
            or not 1 <= port <= 65535
            or parts.fragment
            or "/" in database
            or "," in host
            or "%" in host
        ):
            raise ValueError("Invalid MySQL address")
        tls = _tls(parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True))
    except (ssl.SSLError, UnicodeError, ValueError):
        raise RemoteDbError(
            "invalid-config",
            "Provide a single MySQL server URL with valid TLS options.",
        ) from None
    address = await approved_address(host, port, allow_private_networks)
    username = unquote(parts.username or "")
    password = unquote(parts.password or "")

    def open_connection() -> pymysql.Connection:
        driver = pymysql.Connection(
            host=host,
            port=port,
            user=username,
            password=password,
            database=database or None,
            charset="utf8mb4",
            autocommit=True,
            ssl=tls,
            defer_connect=True,
            read_timeout=5,
            write_timeout=5,
        )
        try:
            # Supply the checked socket while retaining the original TLS hostname.
            sock = socket.create_connection((address, port), timeout=5)
            try:
                driver.connect(sock=sock)
            except BaseException:
                sock.close()
                raise
        except (pymysql.MySQLError, OSError):
            raise RemoteDbError(
                "connection-failed", "MySQL could not connect."
            ) from None
        return driver

    initial = await _work(open_connection)
    return MySqlRemoteDb(
        open_connection, initial, database, size, connection.get("readonly", False)
    )
