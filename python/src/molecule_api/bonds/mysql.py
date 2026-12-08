"""MySQL connections, native transactions, and returned resource mutations."""

import asyncio
import json
import os
import ssl
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from math import isfinite
from urllib.parse import unquote, urlsplit

import aiomysql
import pymysql

from molecule_api.bonds.mysql_ddl import (
    configure_index,
    index_statement,
    names,
    translate_ddl,
)
from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.bonds.sqlite import convert_placeholders, rewrite_sql_code
from molecule_api.database import (
    Connection,
    DatabaseConfig,
    DataStore,
    Field,
    PoolStatistics,
    QueryResult,
    Row,
    SqlCapabilities,
    Values,
    identifier,
)
from molecule_api.secrets import SecretDefinition

SQL_CAPABILITIES: SqlCapabilities = {
    "fk-referential-action": {
        "support": "native",
        "note": "InnoDB enforces translated foreign keys except for SET DEFAULT.",
    },
    "partial-index": {
        "support": "translated",
        "note": "Replace the partial index with a full index on the same columns.",
    },
    "unique-partial-index": {
        "support": "unsupported",
        "note": "A full unique index would reject rows allowed by the predicate.",
    },
}


class MySqlError(RuntimeError):
    def __init__(self, operation: str, errno: int | None) -> None:
        self.errno = errno
        self.sqlstate = f"MYSQL_{errno}" if errno is not None else None
        reason = f" (error {errno})" if errno is not None else ""
        super().__init__(f"MySQL {operation} failed{reason}")


def _error(operation: str, error: pymysql.MySQLError) -> MySqlError:
    errno = error.args[0] if error.args and isinstance(error.args[0], int) else None
    return MySqlError(operation, errno)


def _parameter(value: object) -> object:
    if isinstance(value, datetime) and value.tzinfo is not None:
        return value.astimezone(UTC).replace(tzinfo=None)
    if isinstance(value, (dict, list)):
        return json.dumps(value, separators=(",", ":"))
    return value


def _bound(text: str, values: Values) -> tuple[str, tuple]:
    text, params = convert_placeholders(text, values)
    if not params:
        return text, ()
    text = rewrite_sql_code(
        text.replace("%", "%%"), lambda code: code.replace("?", "%s")
    )
    return text, tuple(_parameter(value) for value in params)


class _Cursor(aiomysql.DictCursor):
    async def _show_warnings(self, connection: aiomysql.Connection) -> None:
        # Server warning text can contain a parameter value from the statement.
        await connection.show_warnings()


class _MySqlConnection(DriverConnection):
    def __init__(self, driver: aiomysql.Connection) -> None:
        self.driver = driver
        self.savepoint = 0

    def in_transaction(self) -> bool:
        return self.driver.get_transaction_status()

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        text, params = _bound(text, values)
        try:
            async with self.driver.cursor(_Cursor) as cursor:
                await cursor.execute(text, params or None)
                if cursor.description is None:
                    return QueryResult(
                        [], cursor.rowcount if cursor.rowcount >= 0 else None
                    )
                fields = tuple(
                    Field(column[0], column[1]) for column in cursor.description
                )
                json_fields = {
                    field.name
                    for field in fields
                    if field.data_type_id == pymysql.constants.FIELD_TYPE.JSON
                }
                rows: list[Row] = []
                for row in await cursor.fetchall():
                    for field, value in list(row.items()):
                        if isinstance(value, datetime) and value.tzinfo is None:
                            row[field] = value.replace(tzinfo=UTC)
                        elif field in json_fields and isinstance(value, str):
                            row[field] = json.loads(value)
                    rows.append(row)
                return QueryResult(rows, len(rows), fields)
        except pymysql.MySQLError as error:
            raise _error("query", error) from None

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[None]:
        if self.in_transaction():
            self.savepoint += 1
            point = f"molecule_{self.savepoint}"
            await self.query(f"SAVEPOINT {point}")
            try:
                yield
            except BaseException:
                await self.query(f"ROLLBACK TO SAVEPOINT {point}")
                raise
            finally:
                await self.query(f"RELEASE SAVEPOINT {point}")
            return
        await self.query("START TRANSACTION")
        try:
            yield
            await self.query("COMMIT")
        except BaseException:
            try:
                await self.query("ROLLBACK")
            except MySqlError:
                self.driver.close()
            raise

    async def migrate(self, scripts: Sequence[str]) -> None:
        # Reject unsupported semantics before the first auto-committing DDL statement.
        statements = [
            statement for script in scripts for statement in translate_ddl(script)
        ]
        columns: dict[str, dict[str, tuple[str, int]]] = {}
        await self.query("SET SESSION FOREIGN_KEY_CHECKS = 0")
        try:
            for statement in statements:
                if (index := index_statement(statement)) is None:
                    await self.query(statement)
                    continue
                table, name = names(index)
                found = await self.query(
                    "SELECT 1 FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = $1 AND index_name = $2 LIMIT 1",
                    (table, name),
                )
                if found.rows:
                    continue
                if table not in columns:
                    table_columns = await self.query(
                        "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = $1",
                        (table,),
                    )
                    columns[table] = {
                        row["COLUMN_NAME"]: (
                            row["DATA_TYPE"],
                            row["CHARACTER_MAXIMUM_LENGTH"] or 0,
                        )
                        for row in table_columns.rows
                    }
                configured = configure_index(statement, columns[table])
                if configured:
                    try:
                        await self.query(configured)
                    except MySqlError as error:
                        if (
                            error.errno != 1061
                        ):  # A simultaneous startup may have created this index.
                            raise
        finally:
            await self.query("SET SESSION FOREIGN_KEY_CHECKS = 1")


class MySqlPool(SqlPool):
    """Use MySQL-native pooling, bind parameters, and normalize returned rows."""

    provider = "mysql"
    sql_capabilities = SQL_CAPABILITIES
    secret_definitions = (
        SecretDefinition(
            "MYSQL_URL", "Connection URL for MySQL. Individual MYSQL_* settings also work.", required=False
        ),
        SecretDefinition(
            "MYSQL_PASSWORD", "Password for a MySQL connection configured with individual settings.", required=False
        ),
    )

    def __init__(
        self,
        url: str | None = None,
        *,
        max_size: int = 10,
        min_size: int = 1,
        connect_timeout: float = 10,
        ssl_context: ssl.SSLContext | None = None,
        on_failure: FailureSink | None = None,
        config: DatabaseConfig | None = None,
    ) -> None:
        super().__init__(on_failure)
        if not 0 <= min_size <= max_size or max_size < 1:
            raise ValueError("MySQL requires nonnegative pool minimum and a positive maximum")
        if not isfinite(connect_timeout) or connect_timeout <= 0:
            raise ValueError("The MySQL connection timeout must be positive and finite")
        self._config = config or DatabaseConfig()
        self._url = url if url is not None else self._config.connection_string
        self._max_size = max_size
        self._min_size = min_size
        self._timeout = connect_timeout
        self._ssl = ssl_context
        self._pool: aiomysql.Pool | None = None
        self._lock = asyncio.Lock()
        self._ended = False
        self._waiting = 0

    def _parameters(self) -> dict:
        url = self._url if self._url is not None else os.getenv("MYSQL_URL")
        if url:
            try:
                parts = urlsplit(url)
                if parts.scheme != "mysql" or not parts.hostname or parts.fragment:
                    raise ValueError("Invalid MySQL connection URL")
                params: dict = {
                    "host": parts.hostname,
                    "port": parts.port or 3306,
                    "user": unquote(parts.username or ""),
                    "password": unquote(parts.password or ""),
                    "db": unquote(parts.path.lstrip("/")),
                }
                if parts.query:
                    raise ValueError("Use explicit MySQL TLS options")
            except ValueError:
                raise ValueError(
                    "MySQL requires a valid mysql:// connection URL"
                ) from None
        else:
            config = self._config
            params = {
                "host": config.host if config.host is not None else os.getenv("MYSQL_HOST", "localhost"),
                "port": config.port if config.port is not None else int(os.getenv("MYSQL_PORT", "3306")),
                "user": config.user if config.user is not None else os.getenv("MYSQL_USER", "root"),
                "password": config.password if config.password is not None else os.getenv("MYSQL_PASSWORD", ""),
                "db": config.database if config.database is not None else os.getenv("MYSQL_DATABASE", ""),
            }
        if not params["db"]:
            raise ValueError(
                "Configure a MySQL database with MYSQL_URL or MYSQL_DATABASE"
            )
        return params

    async def open(self) -> None:
        async with self._lock:
            await self._open_pool()
            self._ended = False

    async def _open_pool(self) -> None:
        if self._pool is not None:
            return
        try:
            self._pool = await aiomysql.create_pool(
                **self._parameters(),
                minsize=self._min_size,
                maxsize=self._max_size,
                autocommit=True,
                charset="utf8mb4",
                ssl=self._ssl,
                connect_timeout=self._timeout,
                init_command="SET SESSION sql_mode=CONCAT_WS(',', NULLIF(@@SESSION.sql_mode,''), 'ANSI_QUOTES'), time_zone='+00:00'",
            )
        except pymysql.MySQLError as error:
            raise _error("connection", error) from None

    async def close(self) -> None:
        if self.get_active_transaction() is not None:
            raise RuntimeError("End the active transaction before closing the MySQL pool")
        async with self._lock:
            self._ended = True
            if self._pool is not None:
                pool, self._pool = self._pool, None
                pool.close()
                await pool.wait_closed()

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        async with self._lock:
            if self._ended:
                raise RuntimeError("The MySQL pool is closed")
            await self._open_pool()
            pool = self._pool
        assert pool is not None
        self._waiting += 1
        try:
            async with asyncio.timeout(self._timeout):
                connection = await pool.acquire()
        except pymysql.MySQLError as error:
            failure = _error("connection", error)
            self._record_failure("acquire", failure)
            raise failure from None
        except TimeoutError as error:
            self._record_failure("acquire", error)
            raise
        finally:
            self._waiting -= 1
        try:
            yield _MySqlConnection(connection)
        finally:
            await pool.release(connection)

    def stats(self) -> PoolStatistics:
        pool = self._pool
        return {
            "total": pool.size if pool is not None else 0,
            "idle": pool.freesize if pool is not None else 0,
            "waiting": self._waiting,
        }

    async def migrate(self, scripts: Sequence[str]) -> None:
        if not scripts:
            return
        if self._transaction.get() is not None:
            raise RuntimeError("MySQL DDL cannot run inside an active transaction")
        async with self._acquire() as driver:
            await driver.migrate(scripts)

    @asynccontextmanager
    async def _mutation(self) -> AsyncIterator[Connection]:
        active = self._transaction.get()
        if active is not None:
            active.require_active()
            yield active
        else:
            async with self.transaction() as connection:
                yield connection

    async def _primary_key(self, connection: Connection, table: str) -> list[Row]:
        result = await connection.query(
            "SELECT k.COLUMN_NAME, c.COLUMN_DEFAULT, c.EXTRA FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.columns c ON c.TABLE_SCHEMA = k.TABLE_SCHEMA AND c.TABLE_NAME = k.TABLE_NAME AND c.COLUMN_NAME = k.COLUMN_NAME WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = $1 AND k.CONSTRAINT_NAME = 'PRIMARY' ORDER BY k.ORDINAL_POSITION",
            (table,),
        )
        return result.rows

    async def insert_row(
        self, table: str, fields: Mapping[str, object], unique: Sequence[str]
    ) -> Row:
        table_ref = identifier(table, allow_hyphen=True)
        async with self._mutation() as connection:
            keys = await self._primary_key(connection, table)
            values = dict(fields)
            for metadata in keys:
                key = metadata["COLUMN_NAME"]
                if (
                    key not in values
                    and "uuid()" in str(metadata["COLUMN_DEFAULT"]).lower()
                ):
                    values[key] = (await connection.query("SELECT UUID() AS id")).rows[
                        0
                    ]["id"]
            columns = ", ".join(map(identifier, values))
            parameters = ", ".join(f"${index}" for index in range(1, len(values) + 1))
            suffix = ""
            if unique:
                safe = identifier(unique[0])
                suffix = f" ON DUPLICATE KEY UPDATE {safe} = {safe}"
            insertion = await connection.query(
                f"INSERT INTO {table_ref} ({columns}) VALUES ({parameters}){suffix}",
                tuple(values.values()),
            )
            if unique and insertion.row_count != 1:
                match = await self._returned(
                    connection, table_ref, {field: values[field] for field in unique}
                )
                if match is None:
                    raise MySqlError("insert", 1062)
                return match

            filters = {
                row["COLUMN_NAME"]: values[row["COLUMN_NAME"]]
                for row in keys
                if row["COLUMN_NAME"] in values
            }
            if len(keys) == 1 and not filters and "auto_increment" in keys[0]["EXTRA"]:
                filters[keys[0]["COLUMN_NAME"]] = (
                    await connection.query("SELECT LAST_INSERT_ID() AS id")
                ).rows[0]["id"]
            found = (
                await self._returned(connection, table_ref, filters)
                if filters
                else None
            )
            if found is None and unique:
                found = await self._returned(
                    connection, table_ref, {field: values[field] for field in unique}
                )
            if found is None:
                raise RuntimeError(
                    "MySQL could not identify the inserted row by its primary key"
                )
            return found

    async def update_row(
        self, table: str, fields: Mapping[str, object], filters: Mapping[str, object]
    ) -> Row | None:
        table_ref = identifier(table, allow_hyphen=True)
        async with self._mutation() as connection:
            before = await self._returned(connection, table_ref, filters)
            if before is None:
                return None
            keys = await self._primary_key(connection, table)
            names = [row["COLUMN_NAME"] for row in keys] or list(filters)
            where, params = DataStore._where(filters, start=len(fields))
            assignments = ", ".join(
                f"{identifier(field)} = ${index}"
                for index, field in enumerate(fields, 1)
            )
            await connection.query(
                f"UPDATE {table_ref} SET {assignments}{where}",
                (*fields.values(), *params),
            )
            return await self._returned(
                connection,
                table_ref,
                {field: fields.get(field, before[field]) for field in names},
            )

    @staticmethod
    async def _returned(
        connection: Connection, table_ref: str, filters: Mapping[str, object]
    ) -> Row | None:
        where, values = DataStore._where(filters)
        result = await connection.query(
            f"SELECT * FROM {table_ref}{where} LIMIT 1 FOR UPDATE", values
        )
        return result.rows[0] if result.rows else None


def create_pool(config: DatabaseConfig | None = None) -> MySqlPool:
    options = config or DatabaseConfig()
    tls = ssl.create_default_context() if options.tls is True else options.tls
    return MySqlPool(
        config=options,
        max_size=options.max_size,
        min_size=options.min_size,
        connect_timeout=options.connection_timeout_millis / 1000,
        ssl_context=tls if isinstance(tls, ssl.SSLContext) else None,
    )
