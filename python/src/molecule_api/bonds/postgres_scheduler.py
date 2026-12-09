"""Coordinate scheduled jobs across runtimes with PostgreSQL session locks."""

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from math import floor

import asyncpg

from molecule_api.bonds.default_scheduler import DefaultScheduler
from molecule_api.bonds.scheduler_runtime import TaskRun
from molecule_api.scheduler import ScheduledHandler, SchedulerTaskRunLock
from molecule_api.secrets import SecretDefinition

DEFAULT_CLASS_ID = 8_675_311
type Connect = Callable[[str], Awaitable[asyncpg.Connection]]
_log = logging.getLogger(__name__)


def advisory_key_for_task(name: str) -> int:
    """Use the same FNV-1a hash of UTF-16 units as the TypeScript bond."""
    code_units = name.encode("utf-16-le", errors="surrogatepass")
    result = 0x811C9DC5
    for offset in range(0, len(code_units), 2):
        result ^= int.from_bytes(code_units[offset : offset + 2], "little")
        result = (result * 0x01000193) & 0xFFFFFFFF
    return result >> 1


async def _connect(dsn: str) -> asyncpg.Connection:
    return await asyncpg.connect(dsn, timeout=10, command_timeout=10)


@dataclass
class _Lease:
    connection: asyncpg.Connection
    handler: asyncio.Task[None]
    timer: asyncio.TimerHandle | None = None


class PostgresTaskRunLock:
    """Hold each advisory lock through the handler and its optional interval window."""

    def __init__(
        self,
        dsn: str | None = None,
        *,
        lock_class_id: int = DEFAULT_CLASS_ID,
        run_uncoordinated_on_lock_error: bool = False,
        connect: Connect = _connect,
    ) -> None:
        self._dsn = dsn
        self._class_id = lock_class_id
        self._fallback = run_uncoordinated_on_lock_error
        self._connect = connect
        self._connection: asyncpg.Connection | None = None
        self._guard = asyncio.Lock()
        self._leases: dict[int, _Lease] = {}
        self._releases: set[asyncio.Task[None]] = set()
        self._closed = False

    async def _session(self) -> asyncpg.Connection:
        if self._connection is None or self._connection.is_closed():
            dsn = self._dsn if self._dsn is not None else os.getenv("DATABASE_URL")
            if not dsn:
                raise ValueError("The PostgreSQL scheduler requires DATABASE_URL")
            connection = await self._connect(dsn)
            connection.add_termination_listener(self._lost)
            self._connection = connection
        return self._connection

    def _lost(self, connection: asyncpg.Connection) -> None:
        if self._connection is connection:
            self._connection = None
        for key, lease in list(self._leases.items()):
            if lease.connection is not connection:
                continue
            if lease.timer is not None:
                lease.timer.cancel()
            if lease.handler.done():
                self._leases.pop(key)
            else:
                lease.handler.cancel()

    async def _release(self, key: int, lease: _Lease) -> None:
        async with self._guard:
            if self._leases.get(key) is not lease:
                return
            self._leases.pop(key)
            connection = lease.connection
            if connection.is_closed():
                return
            try:
                await connection.fetchval(
                    "SELECT pg_advisory_unlock($1::int, $2::int)", self._class_id, key
                )
            except asyncio.CancelledError:
                connection.terminate()
                raise
            except (
                asyncpg.PostgresError,
                asyncpg.InterfaceError,
                OSError,
                TimeoutError,
            ) as error:
                connection.terminate()
                _log.warning(
                    "Scheduler advisory unlock failed (%s).", type(error).__name__
                )

    def _release_later(self, key: int, lease: _Lease) -> None:
        release = asyncio.create_task(self._release(key, lease))
        self._releases.add(release)
        release.add_done_callback(self._releases.discard)

    async def _acquire(self, key: int, run: ScheduledHandler) -> _Lease | None:
        async with self._guard:
            if self._closed or key in self._leases:
                return None
            connection = await self._session()
            try:
                locked = await connection.fetchval(
                    "SELECT pg_try_advisory_lock($1::int, $2::int)", self._class_id, key
                )
            except BaseException:
                if not connection.is_closed():
                    connection.terminate()
                raise
            if locked is not True or connection.is_closed():
                return None

            async def invoke() -> None:
                await run()

            lease = _Lease(connection, asyncio.create_task(invoke()))
            self._leases[key] = lease
            return lease

    async def run_exclusive(
        self, task_name: str, run: ScheduledHandler, *, hold_ms: float = 0
    ) -> bool:
        key = advisory_key_for_task(task_name)
        try:
            lease = await self._acquire(key, run)
        except (
            asyncpg.PostgresError,
            asyncpg.InterfaceError,
            OSError,
            TimeoutError,
            ValueError,
        ) as error:
            _log.warning(
                "Scheduler advisory lock unavailable (%s).", type(error).__name__
            )
            if not self._fallback or self._closed:
                return False
            await run()
            return True
        if lease is None:
            return False
        try:
            await lease.handler
        except BaseException:
            await self._release(key, lease)
            raise
        if hold_ms > 0 and self._leases.get(key) is lease:
            lease.timer = asyncio.get_running_loop().call_later(
                hold_ms / 1000, self._release_later, key, lease
            )
        else:
            await self._release(key, lease)
        return True

    async def close(self) -> None:
        self._closed = True
        async with self._guard:
            leases = list(self._leases.values())
            current = asyncio.current_task()
            handlers = [
                lease.handler for lease in leases if lease.handler is not current
            ]
            for handler in handlers:
                handler.cancel()
        await asyncio.gather(*handlers, return_exceptions=True)
        async with self._guard:
            connection = self._connection
            if connection is not None and not connection.is_closed():
                try:
                    await connection.close(timeout=5)
                finally:
                    if not connection.is_closed():
                        connection.terminate()
            for lease in self._leases.values():
                if lease.timer is not None:
                    lease.timer.cancel()
            self._leases.clear()
        await asyncio.gather(*self._releases, return_exceptions=True)


class PostgresScheduler(DefaultScheduler):
    secret_definitions = (
        SecretDefinition(
            "DATABASE_URL", "PostgreSQL scheduler connection.", required=False
        ),
    )

    def __init__(
        self,
        dsn: str | None = None,
        *,
        stagger_ms: float = 2000,
        lock_class_id: int = DEFAULT_CLASS_ID,
        run_uncoordinated_on_lock_error: bool = False,
        connect: Connect = _connect,
        lock: SchedulerTaskRunLock | None = None,
    ) -> None:
        super().__init__(stagger_ms=stagger_ms)
        self._build_lock = partial(
            PostgresTaskRunLock,
            dsn,
            lock_class_id=lock_class_id,
            run_uncoordinated_on_lock_error=run_uncoordinated_on_lock_error,
            connect=connect,
        )
        self._provided_lock = lock
        self._lock = lock if lock is not None else self._build_lock()
        self._retiring: set[asyncio.Task[None]] = set()

    def stop(self) -> None:
        if not self._started:
            return
        super().stop()
        previous = self._lock
        self._lock = self._provided_lock if self._provided_lock is not None else self._build_lock()
        if not callable(close := getattr(previous, "close", None)):
            return

        async def retire(*runs: asyncio.Task[None]) -> None:
            await asyncio.gather(*runs, return_exceptions=True)
            try:
                await close()
            except Exception as error:  # noqa: BLE001 - host-supplied lock cleanup
                _log.warning("Scheduler lock cleanup failed (%s).", type(error).__name__)

        retirement = asyncio.create_task(retire(*self._runs.values()))
        self._retiring.add(retirement)
        retirement.add_done_callback(self._retiring.discard)

    async def _execute(self, item: TaskRun) -> None:
        interval_ms = item.task.interval_ms
        margin = max(1, min(250, floor(interval_ms * 0.1)))
        await item.execute(
            self._lock,
            hold_ms=max(0, interval_ms - margin),
            include_failure_message=True,
        )

    async def close(self) -> None:
        await super().close()
        await asyncio.gather(*self._retiring)
        if callable(close := getattr(self._lock, "close", None)):
            await close()
