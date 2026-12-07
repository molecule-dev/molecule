"""PostgreSQL connection pool with native numbered parameters."""

import asyncio
import json
import re
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager

import asyncpg

from molecule_api.bonds.sql_pool import DriverConnection, FailureSink, SqlPool
from molecule_api.database import Field, QueryResult, Values
from molecule_api.sql_script import migration_body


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

    async def query(self, text: str, values: Values) -> QueryResult:
        statement = await self.driver.prepare(text)
        rows = [dict(row) for row in await statement.fetch(*values)]
        fields = tuple(
            Field(attribute.name, attribute.type.oid)
            for attribute in statement.get_attributes()
        )
        status = statement.get_statusmsg() or ""
        affected = re.fullmatch(r"(?:INSERT 0|UPDATE|DELETE|MERGE|COPY) (\d+)", status)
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

    async def close(self) -> None:
        """Close the pool after its leases finish."""
        async with self._lock:
            if self._pool is not None:
                await self._pool.close()
                self._pool = None

    @asynccontextmanager
    async def _acquire(self) -> AsyncIterator[DriverConnection]:
        if self._pool is None:
            raise RuntimeError("The PostgreSQL pool is closed")
        async with self._pool.acquire() as driver:
            yield _PostgreSQLConnection(driver)
