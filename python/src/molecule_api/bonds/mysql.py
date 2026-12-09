"""MySQL connections, native transactions, and returned resource mutations."""

import asyncio
import json
import logging
import os
import re
import ssl
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import lru_cache
from math import isfinite
from pathlib import Path
from urllib.parse import unquote, urlsplit

import aiomysql
import pymysql

from molecule_api.bonds.mysql_ddl import (
    configure_index,
    guarded_column_statement,
    index_statement,
    names,
    translate_ddl,
)
from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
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
from molecule_api.migrations import MIGRATION_LEDGER
from molecule_api.secrets import SecretDefinition

_LOG = logging.getLogger(__name__)
_DUPLICATE_DDL = {1007, 1050, 1060, 1061}
_DDL_LOCK = "CONCAT('molecule-schema-', LEFT(SHA2(DATABASE(), 256), 40))"
_ISO_TIMESTAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}")
_MARKER = re.compile(r"(?<![\w$])\$(\d+)|\?\??")
_COMMENT_VERSION = re.compile(r"^/\*(M?)!(\d{5,6})?")
_SESSION_CONTROL = re.compile(
    r"^\s*(?:SET|USE|RESET|LOCK|UNLOCK|PREPARE|DEALLOCATE|CALL|CREATE\s+TEMPORARY|DROP\s+TEMPORARY)\b"
    r"|(?<!@)@(?!@)\w|\bGET_LOCK\s*\(",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class _MySqlSyntax:
    ansi_quotes: bool = True
    backslash_escapes: bool = True
    version: int = 0
    maria: bool = False


@lru_cache(maxsize=4)
def _protected_sql(ansi_quotes: bool, backslash_escapes: bool) -> re.Pattern[str]:
    escaped_single = r"\\[\s\S]|''|[^'\\]" if backslash_escapes else r"''|[^']"
    escaped_double = (
        r'\\[\s\S]|""|[^"\\]' if backslash_escapes and not ansi_quotes else r'""|[^"]'
    )
    return re.compile(
        rf"'(?:{escaped_single})*(?:'|$)|\"(?:{escaped_double})*(?:\"|$)"
        r"|`(?:``|[^`])*(?:`|$)|(?:#|--(?=\s|$))[^\r\n]*"
        r"|/\*(?:[\s\S]*?\*/|[\s\S]*$)"
    )


def _parameter_code(sql: str, syntax: _MySqlSyntax) -> tuple[str, list[tuple[int, int]]]:
    portions = []
    executable = []
    cursor = 0
    for match in _protected_sql(syntax.ansi_quotes, syntax.backslash_escapes).finditer(sql):
        portions.append(sql[cursor : match.start()])
        span = match[0]
        header = _COMMENT_VERSION.match(span) if span.endswith("*/") else None
        version = int(header[2] or 0) if header else 0
        vendor_matches = header and (
            syntax.maria if header[1] else not (syntax.maria and 50700 <= version <= 99999)
        )
        if header and vendor_matches and syntax.version >= version:
            first, last = header.end(), len(span) - 2
            inner, _ = _parameter_code(span[first:last], syntax)
            portions.extend((" " * first, inner, "  "))
            executable.append((match.start() + first, match.start() + last))
        else:
            portions.append(" " * len(span))
        cursor = match.end()
    portions.append(sql[cursor:])
    return "".join(portions), executable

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


def _mysql_identifier(value: object) -> str:
    return ".".join(f"`{part.replace('`', '``')}`" for part in str(value).split("."))


def _comment_parameter(value: object) -> str:
    """Render literal values without allowing them to close an executable comment."""
    if value is None:
        return "NULL"
    if isinstance(value, (str, bytes, bytearray, datetime)):
        if isinstance(value, datetime):
            value = value.isoformat(sep=" ")
        if isinstance(value, str):
            return f"CONVERT(X'{value.encode('utf-8').hex()}' USING utf8mb4)"
        return f"X'{bytes(value).hex()}'"
    if isinstance(value, (int, float)):
        return pymysql.converters.escape_item(value, "utf8mb4")
    raise TypeError("Unsupported MySQL value in an executable comment")


def _bound(
    text: str,
    values: Values,
    syntax: _MySqlSyntax = _MySqlSyntax(),
    *,
    parsed: tuple[str, list[tuple[int, int]]] | None = None,
) -> tuple[str, tuple]:
    source, executable = parsed if parsed is not None else _parameter_code(text, syntax)
    matches = list(_MARKER.finditer(source))
    if not matches:
        return text, ()
    named = [int(match[1]) for match in matches if match[1] is not None]
    if named and len(named) != len(matches):
        raise ValueError("Use either $N or ? placeholders in one statement")
    highest = max(named) if named else len(matches)
    if highest != len(values) or (named and min(named) < 1):
        raise ValueError("MySQL placeholders do not match the supplied parameters")

    parts = []
    params = []
    cursor = 0
    for position, match in enumerate(matches):
        value = _parameter(values[named[position] - 1 if named else position])
        parts.append(text[cursor : match.start()])
        if match[0] == "??":
            name = _mysql_identifier(value)
            if any(first <= match.start() < last for first, last in executable) and "*/" in name:
                raise ValueError("Invalid MySQL identifier in an executable comment")
            parts.append(name)
        elif any(first <= match.start() < last for first, last in executable):
            parts.append(_comment_parameter(value))
        else:
            parts.append(None)
            params.append(value)
        cursor = match.end()
    parts.append(text[cursor:])
    if not params:
        return "".join(parts), ()
    return "".join("%s" if part is None else part.replace("%", "%%") for part in parts), tuple(params)


class _Cursor(aiomysql.DictCursor):
    async def _show_warnings(self, connection: aiomysql.Connection) -> None:
        # Server warning text can contain a parameter value from the statement.
        await connection.show_warnings()


class _MySqlConnection(DriverConnection):
    def __init__(self, driver: aiomysql.Connection) -> None:
        self.driver = driver
        self.savepoint = 0
        self.session_changed = False

    def in_transaction(self) -> bool:
        return self.driver.get_transaction_status() or not self.driver.get_autocommit()

    async def _syntax(self, text: str) -> _MySqlSyntax:
        if not re.search(r"\\|/\*M?!", text) or not ("$" in text or "?" in text):
            return _MySqlSyntax()
        async with self.driver.cursor() as cursor:
            await cursor.execute("SELECT @@SESSION.sql_mode")
            (mode,) = await cursor.fetchone()
        modes = str(mode).split(",")
        version = self.driver.get_server_info()
        release = re.match(r"(\d+)\.(\d+)\.(\d+)", version.removeprefix("5.5.5-"))
        major, minor, patch = map(int, release.groups()) if release else (0, 0, 0)
        return _MySqlSyntax(
            ansi_quotes="ANSI_QUOTES" in modes,
            backslash_escapes="NO_BACKSLASH_ESCAPES" not in modes,
            version=major * 10000 + minor * 100 + patch,
            maria="MariaDB" in version,
        )

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        try:
            syntax = await self._syntax(text)
            parsed = _parameter_code(text, syntax)
            if _SESSION_CONTROL.search(parsed[0]):
                self.session_changed = True
            text, params = _bound(text, values, parsed=parsed)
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
                boolean_fields = {
                    column[0] for column in cursor.description
                    if column[1] == pymysql.constants.FIELD_TYPE.TINY and column[3] == 1
                }
                rows: list[Row] = []
                for row in await cursor.fetchall():
                    for field, value in list(row.items()):
                        if isinstance(value, datetime) and value.tzinfo is None:
                            row[field] = value.replace(tzinfo=UTC)
                        elif field in json_fields and isinstance(value, str):
                            row[field] = json.loads(value)
                        elif field in boolean_fields and type(value) is int:
                            row[field] = bool(value)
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
        await self.migrate_statements(statements)

    async def migrate_statements(self, statements: Sequence[str]) -> None:
        columns: dict[str, dict[str, tuple[str, int]]] = {}
        conditional: list[str] = []
        await self.query("SET SESSION FOREIGN_KEY_CHECKS = 0")
        try:
            for statement in statements:
                if (unguarded := guarded_column_statement(statement)) is not None:
                    conditional.append(unguarded)
                    continue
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
            for statement in conditional:
                try:
                    await self.query(statement)
                except MySqlError as error:
                    if error.errno != 1060:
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

    async def open_for_migrations(self) -> None:
        try:
            await self.open()
            async with self.connect():
                return
        except MySqlError as error:
            if error.errno != 1049:
                raise
        parameters = self._parameters()
        schema = parameters.pop("db").replace("`", "``")
        try:
            async with aiomysql.connect(
                **parameters,
                autocommit=True,
                ssl=self._ssl,
                connect_timeout=self._timeout,
            ) as admin:
                await _MySqlConnection(admin).query(f"CREATE DATABASE IF NOT EXISTS `{schema}`")
        except pymysql.MySQLError as error:
            raise _error("migration connection", error) from None
        await self.open()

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
    async def _acquire(self) -> AsyncIterator[_MySqlConnection]:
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
        driver = _MySqlConnection(connection)
        try:
            yield driver
        finally:
            if driver.session_changed:
                connection.close()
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

    async def migrate_files(self, roots: Sequence[tuple[Path, str]]) -> None:
        files = await asyncio.to_thread(
            lambda: [
                (path, f"{namespace}/{path.name}" if namespace else path.name)
                for directory, namespace in roots
                for path in sorted(directory.glob("*.sql"))
                if path.is_file()
            ]
        )
        if not files:
            return
        async with self._acquire() as connection:
            lock = await connection.query(
                f"SELECT GET_LOCK({_DDL_LOCK}, $1) AS acquired", (self._timeout,)
            )
            if lock.rows[0]["acquired"] != 1:
                raise TimeoutError("Timed out waiting for the MySQL migration lock")
            try:
                await self._apply_files(connection, files)
            finally:
                try:
                    await connection.query(f"SELECT RELEASE_LOCK({_DDL_LOCK})")
                except MySqlError as error:
                    connection.driver.close()
                    self._record_failure("migration-lock-release", error)

    async def _apply_files(
        self, connection: DriverConnection, files: Sequence[tuple[Path, str]]
    ) -> None:
        ledger = f'"{MIGRATION_LEDGER}"'
        tables = await connection.query(
            "SELECT table_name AS name FROM information_schema.tables "
            "WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'"
        )
        adopting = bool(tables.rows) and all(
            row["name"] != MIGRATION_LEDGER for row in tables.rows
        )
        await connection.query(
            f'CREATE TABLE IF NOT EXISTS {ledger} ("file" VARCHAR(255) PRIMARY KEY, '
            '"applied_at" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)'
        )
        rows = await connection.query(f'SELECT "file" FROM {ledger}')
        applied = {row["file"] for row in rows.rows}
        failures: list[Exception] = []
        for path, key in files:
            if key in applied:
                continue
            try:
                source = await asyncio.to_thread(path.read_text, encoding="utf-8")
                await connection.migrate([source])
            except MySqlError as error:
                if error.errno not in _DUPLICATE_DDL:
                    failures.append(
                        RuntimeError(f"Migration {path.name} failed (MySQL error {error.errno}).")
                    )
                    continue
                if not adopting:
                    _LOG.warning("Skipping an already existing object during migration %s", path.name)
                    continue
            # The TypeScript ledger uses VARCHAR with no default. Writing the timestamp
            # here also works with the native TIMESTAMP column in existing Python ledgers.
            await connection.query(
                f'INSERT INTO {ledger} ("file", "applied_at") VALUES ($1, UTC_TIMESTAMP())',
                (key,),
            )
            applied.add(key)
        if failures:
            raise ExceptionGroup("MySQL migration files failed", failures)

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
            values = await self._write_values(connection, table, fields)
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
            values = await self._write_values(connection, table, fields)
            names = [row["COLUMN_NAME"] for row in keys] or list(filters)
            where, params = DataStore._where(filters, start=len(fields))
            assignments = ", ".join(
                f"{identifier(field)} = ${index}"
                for index, field in enumerate(fields, 1)
            )
            await connection.query(
                f"UPDATE {table_ref} SET {assignments}{where}",
                (*values.values(), *params),
            )
            return await self._returned(
                connection,
                table_ref,
                {field: values.get(field, before[field]) for field in names},
            )

    @staticmethod
    async def _write_values(
        connection: Connection, table: str, fields: Mapping[str, object]
    ) -> dict[str, object]:
        values = dict(fields)
        candidates = {
            name: value for name, value in values.items()
            if isinstance(value, str) and _ISO_TIMESTAMP.match(value)
        }
        if not candidates:
            return values
        columns = await connection.query(
            "SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.columns "
            "WHERE table_schema = DATABASE() AND table_name = $1",
            (table,),
        )
        types = {row["COLUMN_NAME"]: row["DATA_TYPE"] for row in columns.rows}
        for name, value in candidates.items():
            if types.get(name) in {"date", "datetime", "timestamp"}:
                values[name] = value.replace("T", " ", 1).removesuffix("Z")
        return values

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
