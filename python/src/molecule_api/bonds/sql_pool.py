"""Connection ownership and transaction behavior shared by the SQL bonds."""

import logging
import re
from abc import ABC, abstractmethod
from asyncio import current_task
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from contextvars import ContextVar

from molecule_api.database import QueryResult, Values

FailureSink = Callable[[dict[str, str]], None]
logger = logging.getLogger(__name__)
_DRIVER_CODE = re.compile(r"(?:[A-Z0-9]{5}|(?:SQLITE|ER)_[A-Z0-9_]{1,40}|MYSQL_[0-9]{1,6})")


def record_database_failure(
    provider: str, sink: FailureSink | None, operation: str, error: Exception
) -> None:
    """Deliver database error classifications without statements or bound values."""
    if sink is None:
        return
    event = {
        "provider": provider,
        "operation": operation,
        "error": type(error).__name__,
    }
    code = (
        getattr(error, "sqlstate", None)
        or getattr(error, "sqlite_errorname", None)
        or getattr(error, "code", None)
    )
    if isinstance(code, str) and _DRIVER_CODE.fullmatch(code):
        event["code"] = code
    try:
        sink(event)
    except Exception as sink_error:  # noqa: BLE001 - observer errors must preserve the driver failure.
        logger.warning("Database failure observer raised %s", type(sink_error).__name__)


class DriverConnection(ABC):
    """Driver operations used by a pool lease."""

    def in_transaction(self) -> bool:
        return False

    def on_connection_loss(
        self, listener: Callable[[ConnectionError], None]
    ) -> Callable[[], None] | None:
        return None

    @abstractmethod
    async def query(self, text: str, values: Values) -> QueryResult: ...

    @abstractmethod
    def transaction(self) -> AbstractAsyncContextManager[None]: ...

    @abstractmethod
    async def migrate(self, scripts: Sequence[str]) -> None: ...


class Lease:
    """Guard a connection against use after release or from another task."""

    def __init__(
        self, driver: DriverConnection, failure: Callable[[str, Exception], None]
    ) -> None:
        self.driver = driver
        self.failure = failure
        self.owner = current_task()
        self.active = True
        self._loss_subscriptions: set[Callable[[], None]] = set()

    def require_active(self) -> None:
        """Ensure the caller still owns this connection."""
        if not self.active or self.owner is not current_task():
            raise RuntimeError(
                "The database connection lease is no longer available to this task"
            )

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        """Run a parameterized query on the leased connection."""
        self.require_active()
        try:
            return await self.driver.query(text, values)
        except Exception as error:
            self.failure("query", error)
            raise

    def on_connection_loss(
        self, listener: Callable[[ConnectionError], None]
    ) -> Callable[[], None]:
        """Listen for a physical disconnect until the lease ends or is unsubscribed."""
        self.require_active()
        remove = self.driver.on_connection_loss(listener)
        if remove is None:
            return lambda: None

        def unsubscribe() -> None:
            if remove in self._loss_subscriptions:
                self._loss_subscriptions.remove(remove)
                remove()

        self._loss_subscriptions.add(remove)
        return unsubscribe

    def deactivate(self) -> None:
        self.active = False
        for remove in self._loss_subscriptions:
            remove()
        self._loss_subscriptions.clear()


class SqlPool(ABC):
    """Share query routing, scoped transactions and sanitized failure telemetry."""

    provider: str

    def __init__(self, failure_sink: FailureSink | None) -> None:
        self._failure_sink = failure_sink
        self._transaction: ContextVar[Lease | None] = ContextVar(
            "transaction", default=None
        )

    @abstractmethod
    def _acquire(self) -> AbstractAsyncContextManager[DriverConnection]: ...

    @asynccontextmanager
    async def connect(self) -> AsyncIterator[Lease]:
        """Lease a dedicated connection until the context exits."""
        if self._transaction.get() is not None:
            raise RuntimeError(
                "Use pool.query() inside a transaction instead of a separate connection."
            )
        async with self._acquire() as driver:
            lease = Lease(driver, self._record_failure)
            try:
                yield lease
            finally:
                lease.deactivate()

    async def query(self, text: str, values: Values = ()) -> QueryResult:
        """Run a query, reusing any transaction scoped to this task."""
        active = self._transaction.get()
        if active is not None:
            return await active.query(text, values)
        async with self.connect() as connection:
            result = await connection.query(text, values)
            if connection.driver.in_transaction():
                raise RuntimeError(
                    "Use pool.connect() or pool.transaction() to open a database transaction."
                )
            return result

    def get_active_transaction(self) -> Lease | None:
        """Return the transaction lease scoped to the calling task."""
        lease = self._transaction.get()
        if lease is not None:
            lease.require_active()
        return lease

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[Lease]:
        """Commit on success, roll back on error, and use savepoints when nested."""
        active = self._transaction.get()
        if active is not None:
            active.require_active()
            async with self._transaction_scope(active.driver) as nested:
                yield nested
            return
        async with self._acquire() as driver, self._transaction_scope(driver) as lease:
            yield lease

    @asynccontextmanager
    async def _transaction_scope(
        self, driver: DriverConnection
    ) -> AsyncIterator[Lease]:
        lease = Lease(driver, self._record_failure)
        token = self._transaction.set(lease)
        try:
            async with driver.transaction():
                yield lease
        except Exception as error:
            self._record_failure("transaction", error)
            raise
        finally:
            self._transaction.reset(token)
            lease.deactivate()

    async def migrate(self, scripts: Sequence[str]) -> None:
        """Apply trusted migration scripts as one transaction."""
        async with self.transaction() as lease:
            await lease.driver.migrate(scripts)

    def _record_failure(self, operation: str, error: Exception) -> None:
        record_database_failure(self.provider, self._failure_sink, operation, error)
