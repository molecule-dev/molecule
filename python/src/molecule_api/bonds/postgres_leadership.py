"""Elect one instance through a PostgreSQL session advisory lock."""

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from inspect import isawaitable
from math import isfinite
from ssl import SSLContext

import asyncpg

from molecule_api.leadership import (
    AcquireLeadership,
    LeaderLockFactory,
    LeaderLockSession,
    LeadershipHook,
    LeadershipState,
)
from molecule_api.secrets import SecretDefinition

DEFAULT_LOCK_ID = 8_675_310
_logger = logging.getLogger(__name__)
type Connect = Callable[[str, SSLContext | bool | None], Awaitable[asyncpg.Connection]]


class PgLeaderLockSession:
    def __init__(
        self, connection: asyncpg.Connection, lock_id: int, *, heartbeat_ms: int = 5000
    ) -> None:
        self._connection = connection
        self._lock_id = lock_id
        self._heartbeat_interval = max(50, min(5000, heartbeat_ms)) / 1000
        self._lost_handler: Callable[[], None] | None = None
        self._heartbeat: asyncio.Task[None] | None = None
        self._lost = False
        self._closing = False
        self._configured = False
        self._owns_lock = False
        self._guard = asyncio.Lock()
        self._connection.add_termination_listener(self._connection_lost)

    def _connection_lost(self, _connection: asyncpg.Connection) -> None:
        if self._lost or self._closing:
            return
        self._lost = True
        if (
            self._heartbeat is not None
            and self._heartbeat is not asyncio.current_task()
        ):
            self._heartbeat.cancel()
        if self._lost_handler is not None:
            self._lost_handler()

    def on_lost(self, handler: Callable[[], None]) -> None:
        self._lost_handler = handler
        if self._lost:
            handler()

    async def _query(self, sql: str, *args: object) -> object:
        try:
            return await self._connection.fetchval(sql, *args, timeout=5)
        except Exception:
            self._connection_lost(self._connection)
            if not self._connection.is_closed():
                self._connection.terminate()
            raise

    async def _keep_alive(self) -> None:
        while not self._lost and not self._closing:
            await asyncio.sleep(self._heartbeat_interval)
            try:
                await self._query("SELECT 1")
            except Exception as error:  # noqa: BLE001 - the failed query already notified the provider
                _logger.warning(
                    "Leadership heartbeat failed (%s).", type(error).__name__
                )
                return

    async def try_lock(self) -> bool:
        async with self._guard:
            if self._lost or self._closing:
                return False
            if self._owns_lock:
                return True
            if not self._configured:
                await self._query(
                    "SELECT set_config('idle_session_timeout', '15s', false)"
                )
                self._configured = True
            held = await self._query(
                "SELECT pg_try_advisory_lock($1::bigint)", self._lock_id
            )
            if held is True and not self._lost:
                self._owns_lock = True
                self._heartbeat = asyncio.create_task(self._keep_alive())
            return self._owns_lock

    async def release(self) -> None:
        async with self._guard:
            if self._closing:
                return
            self._closing = True
            self._connection.remove_termination_listener(self._connection_lost)
            if self._heartbeat is not None:
                self._heartbeat.cancel()
                await asyncio.gather(self._heartbeat, return_exceptions=True)
            if not self._connection.is_closed():
                try:
                    if self._owns_lock:
                        await self._query(
                            "SELECT pg_advisory_unlock($1::bigint)", self._lock_id
                        )
                    await self._connection.close(timeout=5)
                except Exception:  # noqa: BLE001 - closing the session also releases the lock
                    if not self._connection.is_closed():
                        self._connection.terminate()


async def _connect(dsn: str, ssl: SSLContext | bool | None) -> asyncpg.Connection:
    return await asyncpg.connect(dsn, ssl=ssl, timeout=10, command_timeout=5)


def create_postgres_lock_factory(
    lock_id: int,
    *,
    connection_string: str | None = None,
    ssl: SSLContext | bool | None = None,
    connect: Connect = _connect,
    heartbeat_ms: int = 5000,
) -> LeaderLockFactory:
    if type(lock_id) is not int or not -(2**63) <= lock_id < 2**63:
        raise ValueError("An advisory lock id must fit a signed 64-bit integer.")

    async def create() -> LeaderLockSession:
        url = (
            os.environ.get("DATABASE_URL")
            if connection_string is None
            else connection_string
        )
        if not url:
            raise RuntimeError(
                "DATABASE_URL or an explicit PostgreSQL connection string is required for leadership."
            )
        return PgLeaderLockSession(
            await connect(url, ssl), lock_id, heartbeat_ms=heartbeat_ms
        )

    return create


class PostgresLeadership:
    secret_definitions = (
        SecretDefinition(
            "DATABASE_URL", "PostgreSQL connection URL used for instance leadership."
        ),
    )

    def __init__(
        self,
        create_session: LeaderLockFactory | None = None,
        *,
        lock_id: int = DEFAULT_LOCK_ID,
        retry_ms: int | Callable[[], int] = 2000,
    ) -> None:
        self._create = create_session or create_postgres_lock_factory(lock_id)
        self._lock_id = lock_id
        self._retry_ms = retry_ms
        self._leader = False
        self._stopped = False
        self._worker: asyncio.Task[None] | None = None
        self._startup: asyncio.Task[None] | None = None

    def is_leader(self) -> bool:
        return self._leader

    def state(self) -> LeadershipState:
        if self._stopped:
            return "stopped"
        return "leader" if self._leader else "follower"

    def _delay(self) -> float:
        raw = self._retry_ms() if callable(self._retry_ms) else self._retry_ms
        return max(50, raw if isfinite(raw) else 2000) / 1000

    async def _invoke(self, hook: LeadershipHook | None, phase: str) -> None:
        if hook is None:
            return
        try:
            result = hook()
            if isawaitable(result):
                await result
        except Exception as error:  # noqa: BLE001 - operator hooks may fail independently of the lock
            _logger.error(
                "Leadership %s hook failed (%s).", phase, type(error).__name__
            )

    async def _hold(
        self,
        session: LeaderLockSession,
        lost: asyncio.Event,
        options: AcquireLeadership,
    ) -> None:
        while not lost.is_set() and not self._stopped:
            acquired = await session.try_lock()
            if lost.is_set() or self._stopped:
                return
            if acquired:
                self._leader = True
                _logger.info("Acquired platform leadership for lock %s.", self._lock_id)
                self._startup = asyncio.create_task(
                    self._invoke(options.on_acquired, "acquired")
                )
                await lost.wait()
                return
            try:
                await asyncio.wait_for(lost.wait(), timeout=self._delay())
            except TimeoutError:
                pass

    async def _attempt(self, options: AcquireLeadership) -> bool:
        session: LeaderLockSession | None = None
        lost = asyncio.Event()
        was_leader = False
        active = True

        def unavailable() -> None:
            nonlocal was_leader
            if active:
                was_leader = was_leader or self._leader
                self._leader = False
                lost.set()

        try:
            session = await self._create()
            session.on_lost(unavailable)
            await self._hold(session, lost, options)
        except Exception as error:  # noqa: BLE001 - a failed lock attempt must be retried
            _logger.warning(
                "Leadership lock attempt failed (%s).", type(error).__name__
            )
        finally:
            active = False
            self._leader = False
            if self._startup is not None:
                self._startup.cancel()
                await asyncio.gather(self._startup, return_exceptions=True)
                self._startup = None
            if session is not None:
                try:
                    await session.release()
                except Exception as error:  # noqa: BLE001 - retry if a stale session cannot be closed
                    _logger.warning(
                        "Leadership session release failed (%s).", type(error).__name__
                    )
        return was_leader

    async def _contend(self, options: AcquireLeadership) -> None:
        while not self._stopped:
            was_leader = await self._attempt(options)
            if was_leader and not self._stopped:
                _logger.warning("Lost platform leadership. Stopping leader-only work.")
                await self._invoke(options.on_lost, "lost")
            if not self._stopped:
                await asyncio.sleep(self._delay())

    def acquire(self, options: AcquireLeadership) -> None:
        if self._worker is None and not self._stopped:
            self._worker = asyncio.get_running_loop().create_task(
                self._contend(options)
            )

    async def release(self) -> None:
        current = asyncio.current_task()
        if current is self._startup:
            self._startup = None
        if not self._stopped:
            self._stopped = True
            self._leader = False
            if self._worker is not None and self._worker is not current:
                self._worker.cancel()
        if self._worker is not None and self._worker is not current:
            await asyncio.gather(asyncio.shield(self._worker), return_exceptions=True)

    async def close(self) -> None:
        await self.release()
