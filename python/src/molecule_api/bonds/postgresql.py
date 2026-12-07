"""PostgreSQL connection pool with native numbered parameters."""

import asyncio
import json
import logging
import os
import re
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager, suppress
from urllib.parse import parse_qs, unquote, urlsplit

import asyncpg

from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.database import Field, PoolStatistics, QueryResult, Values
from molecule_api.sql_script import migration_body

_LOG = logging.getLogger(__name__)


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

    def __init__(
        self,
        dsn: str | None = None,
        *,
        max_size: int = 10,
        on_failure: FailureSink | None = None,
    ) -> None:
        super().__init__(on_failure)
        self._dsn = dsn
        self._max_size = max_size
        self._lock = asyncio.Lock()
        self._pool: asyncpg.Pool | None = None
        self._waiting = 0

    async def open(self) -> None:
        """Connect to PostgreSQL using explicit configuration or standard PG environment variables."""
        async with self._lock:
            if self._pool is None:
                self._pool = await asyncpg.create_pool(
                    self._dsn,
                    min_size=1,
                    max_size=self._max_size,
                    init=_configure,
                    statement_cache_size=0,
                )

    async def open_for_migrations(self) -> None:
        """Provision an explicitly configured database before applying migrations."""
        try:
            await self.open()
        except asyncpg.InvalidCatalogNameError:
            parsed = urlsplit(self._dsn or "")
            query = parse_qs(parsed.query)
            database = (
                unquote(parsed.path.removeprefix("/"))
                or (query.get("dbname") or query.get("database") or [""])[-1]
                or os.getenv("PGDATABASE")
            )
            if not database:
                raise
            admin = await asyncpg.connect(self._dsn, database="postgres")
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
            if self._pool is not None:
                await self._pool.close()
                self._pool = None

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        pool = self._pool
        if pool is None:
            raise RuntimeError("The PostgreSQL pool is closed")
        self._waiting += 1
        try:
            driver = await pool.acquire()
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
