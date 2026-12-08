"""PostgreSQL connection pool with native numbered parameters."""

import asyncio
import json
import logging
import os
import re
import ssl
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager, suppress
from functools import cache
from ipaddress import ip_address
from math import isfinite
from typing import TypedDict
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

import asyncpg

from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.database import (
    DatabaseConfig,
    Field,
    PoolStatistics,
    QueryResult,
    SqlCapabilities,
    Values,
)
from molecule_api.secrets import SecretDefinition
from molecule_api.sql_script import migration_body

_LOG = logging.getLogger(__name__)

SQL_CAPABILITIES: SqlCapabilities = {
    "fk-referential-action": {
        "support": "native",
        "note": "PostgreSQL applies the migration as written and enforces its referential actions.",
    },
    "partial-index": {
        "support": "native",
        "note": "The bond applies PostgreSQL partial indexes as written.",
    },
    "unique-partial-index": {
        "support": "native",
        "note": "PostgreSQL enforces uniqueness only on rows that match the predicate.",
    },
}


class _ConnectionOptions(TypedDict):
    host: str | None
    port: int | None
    database: str | None
    user: str | None
    password: str | None


def is_local_url(dsn: str) -> bool:
    """Recognize Unix sockets, loopback addresses and explicit libpq TLS opt-out."""
    parsed = urlsplit(dsn)
    options = parse_qs(parsed.query)
    if options.get("sslmode", [None])[-1] == "disable":
        return True
    addresses = (options.get("host") or [parsed.netloc.rsplit("@", 1)[-1]])[-1]
    for entry in addresses.split(","):
        host = unquote(entry)
        if not host or host.startswith("/"):
            continue
        if host.count(":") <= 1 or host.startswith("["):
            host = urlsplit(f"postgres://{host}").hostname
        if host is None:
            return False
        if host == "localhost":
            continue
        try:
            if ip_address(host).is_loopback:
                continue
        except ValueError:
            pass
        return False
    return True


@cache
def _warn_unverified_tls() -> None:
    _LOG.warning(
        "PostgreSQL TLS certificate verification is disabled by configuration."
    )


def derive_ssl(dsn: str) -> bool | ssl.SSLContext:
    """Verify remote servers using their private CA bundle or system trust roots."""
    if is_local_url(dsn):
        return False
    options = parse_qs(urlsplit(dsn).query)
    ca = (options.get("sslrootcert") or [os.getenv("PGSSLROOTCERT")])[-1]
    if ca:
        try:
            return ssl.create_default_context(cafile=ca)
        except OSError:
            _LOG.warning("The PostgreSQL CA bundle could not be loaded.")
            return ssl.create_default_context()
    context = ssl.create_default_context()
    if (
        options.get("sslmode", [None])[-1] == "no-verify"
        or os.getenv("DATABASE_SSL_REJECT_UNAUTHORIZED") == "false"
    ):
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
        _warn_unverified_tls()
    return context


async def _configure(connection: asyncpg.Connection) -> None:
    # Resource identifiers use strings on the wire and the shared store accepts JSON values.
    await connection.set_type_codec(
        "uuid", schema="pg_catalog", encoder=str, decoder=str
    )
    for type_name in ("json", "jsonb"):
        await connection.set_type_codec(
            type_name, schema="pg_catalog", encoder=json.dumps, decoder=json.loads
        )


class _PostgreSQLConnection(DriverConnection):
    def __init__(self, driver: asyncpg.Connection) -> None:
        self.driver = driver

    def in_transaction(self) -> bool:
        return self.driver.is_in_transaction()

    def on_connection_loss(
        self, listener: Callable[[ConnectionError], None]
    ) -> Callable[[], None]:
        driver = self.driver
        subscribed = True

        def disconnected(_connection: asyncpg.Connection) -> None:
            if subscribed:
                try:
                    listener(ConnectionError("The PostgreSQL connection was closed."))
                except Exception as error:  # noqa: BLE001 - a subscriber must not interrupt pool cleanup
                    _LOG.warning(
                        "PostgreSQL connection loss listener raised %s.",
                        type(error).__name__,
                    )

        try:
            if driver.is_closed():
                disconnected(driver)
            else:
                driver.add_termination_listener(disconnected)
        except asyncpg.InterfaceError:
            disconnected(driver)

        def unsubscribe() -> None:
            nonlocal subscribed
            if subscribed:
                subscribed = False
                with suppress(asyncpg.InterfaceError):
                    if not driver.is_closed():
                        driver.remove_termination_listener(disconnected)

        return unsubscribe

    async def query(self, text: str, values: Values) -> QueryResult:
        statement = await self.driver.prepare(text)
        rows = [dict(row) for row in await statement.fetch(*values)]
        fields = tuple(
            Field(attribute.name, attribute.type.oid)
            for attribute in statement.get_attributes()
        )
        status = statement.get_statusmsg() or ""
        affected = re.fullmatch(
            r"(?:INSERT 0|SELECT|UPDATE|DELETE|MERGE|COPY|FETCH|MOVE) (\d+)", status
        )
        return QueryResult(rows, int(affected[1]) if affected else None, fields)

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[None]:
        async with self.driver.transaction():
            yield

    async def migrate(self, scripts: Sequence[str]) -> None:
        for script in scripts:
            await self.driver.execute(migration_body(script))


class PostgreSQLPool(SqlPool):
    """Lease PostgreSQL connections and keep credentials out of diagnostics."""

    provider = "postgresql"
    secret_definitions = (
        SecretDefinition(
            "DATABASE_URL",
            "PostgreSQL connection URL — Postgres connection string; locally, use the Docker Compose default. "
            "Provisioned automatically in molecule.dev sandboxes.",
            example="postgres://user:pass@localhost:5432/myapp",
            default="postgres://molecule:molecule@127.0.0.1:5432/myapp",
        ),
    )
    sql_capabilities = SQL_CAPABILITIES

    def __init__(
        self,
        dsn: str | None = None,
        *,
        host: str | None = None,
        port: int | None = None,
        database: str | None = None,
        user: str | None = None,
        password: str | None = None,
        max_size: int | None = None,
        min_size: int = 1,
        connection_timeout: float = 10,
        idle_timeout: float = 30,
        tls: ssl.SSLContext | bool | None = None,
        on_failure: FailureSink | None = None,
    ) -> None:
        super().__init__(on_failure)
        self._dsn = dsn
        self._connection_options = _ConnectionOptions(
            host=host, port=port, database=database, user=user, password=password
        )
        if max_size is None:
            try:
                max_size = int(os.getenv("DATABASE_POOL_MAX", "10"))
            except ValueError:
                raise ValueError(
                    "DATABASE_POOL_MAX must be a positive integer."
                ) from None
        self._max_size = max_size
        if (
            type(min_size) is not int
            or type(self._max_size) is not int
            or not 0 <= min_size <= self._max_size
            or self._max_size < 1
        ):
            raise ValueError(
                "PostgreSQL pool sizes must satisfy 0 <= min_size <= max_size and max_size >= 1."
            )
        if not isfinite(connection_timeout) or connection_timeout <= 0:
            raise ValueError(
                "The PostgreSQL connection timeout must be positive and finite."
            )
        if not isfinite(idle_timeout) or idle_timeout < 0:
            raise ValueError(
                "The PostgreSQL idle timeout must be non-negative and finite."
            )
        self._min_size = min_size
        self._connection_timeout = connection_timeout
        self._idle_timeout = idle_timeout
        self._tls = tls
        self._lock = asyncio.Lock()
        self._pool: asyncpg.Pool | None = None
        self._waiting = 0
        self._closed = False

    def _tls_options(self) -> ssl.SSLContext | bool | None:
        if self._tls is not None:
            return self._tls
        if host := self._connection_options.get("host"):
            return derive_ssl(f"postgresql:///?{urlencode({'host': host})}")
        return derive_ssl(self._dsn) if self._dsn else None

    async def open(self) -> None:
        """Connect to PostgreSQL using explicit configuration or standard PG environment variables."""
        async with self._lock:
            await self._open_pool()
            self._closed = False

    async def _open_pool(self) -> None:
        if self._pool is None:
            self._pool = await asyncpg.create_pool(
                self._dsn,
                min_size=self._min_size,
                max_size=self._max_size,
                ssl=self._tls_options(),
                timeout=self._connection_timeout,
                max_inactive_connection_lifetime=self._idle_timeout,
                init=_configure,
                statement_cache_size=0,
                **self._connection_options,
            )

    async def open_for_migrations(self) -> None:
        """Provision an explicitly configured database before applying migrations."""
        try:
            await self.open()
            if self._min_size == 0:
                async with self.connect():
                    pass
        except asyncpg.InvalidCatalogNameError:
            parsed = urlsplit(self._dsn or "")
            query = parse_qs(parsed.query)
            database = (
                self._connection_options.get("database")
                or unquote(parsed.path.removeprefix("/"))
                or (query.get("dbname") or query.get("database") or [""])[-1]
                or os.getenv("PGDATABASE")
            )
            if not database:
                raise
            admin = await asyncpg.connect(
                self._dsn,
                ssl=self._tls_options(),
                timeout=self._connection_timeout,
                **{**self._connection_options, "database": "postgres"},
            )
            exists = "SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1"
            try:
                if not await admin.fetchval(exists, database):
                    quoted = database.replace('"', '""')
                    try:
                        await admin.execute(f'CREATE DATABASE "{quoted}"')
                    except (
                        asyncpg.DuplicateDatabaseError,
                        asyncpg.UniqueViolationError,
                    ):
                        if not await admin.fetchval(exists, database):
                            raise
            finally:
                await admin.close()
            await self.open()

    async def close(self) -> None:
        """Close the pool after its leases finish."""
        async with self._lock:
            self._closed = True
            if self._pool is not None:
                pool, self._pool = self._pool, None
                await pool.close()

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        pool = self._pool
        if pool is None:
            async with self._lock:
                if self._closed:
                    raise RuntimeError("The PostgreSQL pool is closed")
                await self._open_pool()
                pool = self._pool
                assert pool is not None
        self._waiting += 1
        try:
            driver = await pool.acquire(timeout=self._connection_timeout)
        finally:
            self._waiting -= 1
        try:
            yield _PostgreSQLConnection(driver)
        finally:
            try:
                with suppress(asyncpg.InterfaceError):
                    if not driver.is_closed() and driver.is_in_transaction():
                        await driver.execute("ROLLBACK")
            finally:
                await pool.release(driver)

    def stats(self) -> PoolStatistics:
        pool = self._pool
        return {
            "total": pool.get_size() if pool is not None else 0,
            "idle": pool.get_idle_size() if pool is not None else 0,
            "waiting": self._waiting,
        }


def create_pool(config: DatabaseConfig | None = None) -> PostgreSQLPool:
    """Create an independent pool from a DSN or individual connection options."""
    settings = config if config is not None else DatabaseConfig()
    return PostgreSQLPool(
        settings.connection_string,
        host=settings.host,
        port=settings.port,
        database=settings.database,
        user=settings.user,
        password=settings.password,
        max_size=settings.max_size,
        min_size=settings.min_size,
        connection_timeout=settings.connection_timeout_millis / 1000,
        idle_timeout=settings.idle_timeout_millis / 1000,
        tls=settings.tls,
    )
