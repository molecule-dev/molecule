"""Pinned PostgreSQL inspection with native binding and TLS verification."""

import asyncio
import math
import time
from collections.abc import Sequence
from urllib.parse import parse_qsl, unquote, urlsplit

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool, PoolTimeout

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

_TLS = {"disable", "prefer", "require", "verify-ca", "verify-full"}


async def _target(url: str, allow_private_networks: bool) -> dict[str, str | int]:
    try:
        parts = urlsplit(url)
        host = parts.hostname
        port = parts.port if parts.port is not None else 5432
        database = unquote(parts.path.removeprefix("/"))
        if (
            parts.scheme not in {"postgresql", "postgres"}
            or not host
            or not 1 <= port <= 65535
            or parts.fragment
            or "/" in database
            or "," in host
            or "%" in host
        ):
            raise ValueError("Invalid PostgreSQL address")
        settings = parse_qsl(parts.query, keep_blank_values=True, strict_parsing=True)
        if settings and (
            len(settings) != 1
            or settings[0][0] != "sslmode"
            or settings[0][1] not in _TLS
        ):
            raise ValueError("Unsupported PostgreSQL address options")
        sslmode = settings[0][1] if settings else "prefer"
    except (UnicodeError, ValueError):
        raise RemoteDbError(
            "invalid-config",
            "Provide a single PostgreSQL server URL with an optional SSL mode.",
        ) from None

    address = await approved_address(host, port, allow_private_networks)
    # libpq dials hostaddr while retaining host for TLS certificate verification.
    return {
        "host": host,
        "hostaddr": address,
        "port": port,
        "sslmode": sslmode,
        "dbname": database,
        "user": unquote(parts.username or ""),
        "password": unquote(parts.password or ""),
        "connect_timeout": 5,
    }


class _Connection(psycopg.AsyncConnection):
    @classmethod
    async def connect(cls, conninfo: str = "", **kwargs):
        try:
            return await super().connect(conninfo, **kwargs)
        except psycopg.Error:
            # The pool logs failed connections. Only pass a fixed diagnostic to it.
            raise RemoteDbError(
                "connection-failed", "PostgreSQL could not connect."
            ) from None


class PostgresRemoteDb:
    type: RemoteDbType = "postgresql"

    def __init__(self, pool: AsyncConnectionPool[_Connection], readonly: bool) -> None:
        self.readonly = readonly
        self._pool = pool
        self._connected = True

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
                "The read-only PostgreSQL connection rejected a mutation.",
            )
        started = time.monotonic()
        try:
            async with (
                asyncio.timeout(timeout / 1000),
                self._pool.connection() as connection,
                connection.transaction(),
            ):
                if self.readonly:
                    await connection.execute("SET TRANSACTION READ ONLY")
                await connection.execute(
                    "SELECT set_config('statement_timeout', %s, true)",
                    (str(max(1, math.floor(timeout))),),
                )
                async with psycopg.AsyncRawCursor(
                    connection, row_factory=dict_row
                ) as cursor:
                    await cursor.execute(sql, tuple(params) if params else None)
                    columns: list[QueryColumn] = [
                        {"name": field.name, "dataType": str(field.type_code)}
                        for field in cursor.description or ()
                    ]
                    found = await cursor.fetchmany(limit + 1) if columns else []
                    result: RemoteQueryResult = {
                        "columns": columns,
                        "rows": found[:limit],
                        "rowCount": max(0, cursor.rowcount),
                        "executionTimeMs": (time.monotonic() - started) * 1000,
                    }
                    if len(found) > limit:
                        result["truncated"] = True
                    return result
        except (TimeoutError, PoolTimeout, psycopg.errors.QueryCanceled):
            raise RemoteDbError(
                "timeout", "PostgreSQL stopped a query after its execution deadline."
            ) from None
        except psycopg.errors.ReadOnlySqlTransaction:
            raise RemoteDbError(
                "readonly-violation",
                "The read-only PostgreSQL connection rejected a mutation.",
            ) from None
        except (psycopg.Error, ValueError):
            raise RemoteDbError(
                "query-failed", "PostgreSQL could not execute the query."
            ) from None

    async def list_schemas(self) -> list[SchemaInfo]:
        result = await self.run_query("""
            SELECT nspname AS name FROM pg_catalog.pg_namespace
            WHERE nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
            AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
            ORDER BY nspname
        """)
        return [{"name": str(row["name"])} for row in result["rows"]]

    async def list_tables(self, schema: str | None = None) -> list[TableInfo]:
        result = await self.run_query(
            """
            SELECT table_schema, table_name, table_type FROM information_schema.tables
            WHERE table_schema = $1 ORDER BY table_name
        """,
            (schema or "public",),
        )
        return [
            {
                "schema": str(row["table_schema"]),
                "name": str(row["table_name"]),
                "type": "view" if row["table_type"] == "VIEW" else "table",
            }
            for row in result["rows"]
        ]

    async def describe_table(self, schema_name: str, table_name: str) -> TableSchema:
        coordinates = (schema_name, table_name)
        exists = await self.run_query(
            "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2",
            coordinates,
        )
        if not exists["rows"]:
            raise RemoteDbError(
                "table-not-found", "The PostgreSQL table or view was not found."
            )
        fields = await self.run_query(
            """
            SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS data_type,
                   NOT a.attnotnull AS nullable, pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS default_value,
                   EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS primary_key
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_attribute a ON a.attrelid = c.oid
            LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
            WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum
        """,
            coordinates,
        )
        columns: list[ColumnSchema] = []
        for row in fields["rows"]:
            column: ColumnSchema = {
                "name": str(row["name"]),
                "dataType": str(row["data_type"]),
                "nullable": bool(row["nullable"]),
                "primaryKey": bool(row["primary_key"]),
            }
            if row["default_value"] is not None:
                column["defaultValue"] = str(row["default_value"])
            columns.append(column)
        found_indexes = await self.run_query(
            """
            SELECT x.relname AS name, i.indisunique AS unique_index,
              ARRAY(SELECT pg_catalog.pg_get_indexdef(i.indexrelid, s, true)
                    FROM generate_series(1, i.indnkeyatts) AS s ORDER BY s) AS columns
            FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_class x ON x.oid = i.indexrelid
            WHERE n.nspname = $1 AND c.relname = $2 ORDER BY x.relname
        """,
            coordinates,
        )
        indexes: list[IndexSchema] = []
        for row in found_indexes["rows"]:
            items = row["columns"]
            indexes.append(
                {
                    "name": str(row["name"]),
                    "unique": bool(row["unique_index"]),
                    "columns": [str(column) for column in items]
                    if isinstance(items, list)
                    else [],
                }
            )
        found_keys = await self.run_query(
            """
            SELECT f.conname AS name, rn.nspname AS remote_schema, r.relname AS remote_table,
                   a.attname AS local_column, ra.attname AS remote_column
            FROM pg_constraint f JOIN pg_class c ON c.oid = f.conrelid
            JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_class r ON r.oid = f.confrelid
            JOIN pg_namespace rn ON rn.oid = r.relnamespace
            JOIN LATERAL unnest(f.conkey, f.confkey) WITH ORDINALITY AS k(local_key, remote_key, ord) ON TRUE
            JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.local_key
            JOIN pg_attribute ra ON ra.attrelid = r.oid AND ra.attnum = k.remote_key
            WHERE f.contype = 'f' AND n.nspname = $1 AND c.relname = $2 ORDER BY f.conname, k.ord
        """,
            coordinates,
        )
        keys: dict[str, ForeignKeySchema] = {}
        for row in found_keys["rows"]:
            name = str(row["name"])
            key = keys.setdefault(
                name,
                {
                    "name": name,
                    "columns": [],
                    "referencedSchema": str(row["remote_schema"]),
                    "referencedTable": str(row["remote_table"]),
                    "referencedColumns": [],
                },
            )
            key["columns"].append(str(row["local_column"]))
            key["referencedColumns"].append(str(row["remote_column"]))
        return {
            "schema": schema_name,
            "name": table_name,
            "columns": columns,
            "indexes": indexes,
            "foreignKeys": list(keys.values()),
        }

    async def disconnect(self) -> None:
        if self._connected:
            self._connected = False
            await self._pool.close()


async def connect_postgresql(
    connection: RemoteDbConnection, *, allow_private_networks: bool
) -> PostgresRemoteDb:
    size = connection.get("poolSize", 4)
    if type(size) is not int or size <= 0 or size > 64:
        raise RemoteDbError(
            "invalid-config", "PostgreSQL pool size must be an integer from 1 to 64."
        )
    target = await _target(connection["url"], allow_private_networks)
    pool = AsyncConnectionPool(
        "",
        connection_class=_Connection,
        kwargs={**target, "autocommit": True},
        min_size=1,
        max_size=size,
        open=False,
        timeout=5,
        name="molecule-remote-postgresql",
    )
    try:
        await pool.open(wait=True, timeout=5)
    except (PoolTimeout, psycopg.Error):
        await pool.close()
        raise RemoteDbError(
            "connection-failed", "PostgreSQL could not connect."
        ) from None
    return PostgresRemoteDb(pool, connection.get("readonly", False))
