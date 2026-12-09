"""Verify app-scoped leadership and failover using dedicated PostgreSQL sessions."""

import asyncio
import os
from secrets import randbelow
from uuid import uuid4

import asyncpg
import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.postgres_leadership import (
    PgLeaderLockSession,
    PostgresLeadership,
    create_postgres_lock_factory,
)
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.leadership import AcquireLeadership, InstanceLeadership
from molecule_api.project import from_environment


@pytest.fixture
def pg_dsn():
    dsn = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not dsn:
        pytest.skip(
            "MOLECULE_TEST_POSTGRESQL_URL is required for live leadership verification"
        )
    return dsn


async def test_core_defaults_factory_configuration_and_retry(monkeypatch, caplog):
    leadership = InstanceLeadership(BondRegistry())
    assert not leadership.has_provider()
    assert not leadership.is_leader() and leadership.state() == "follower"
    await leadership.release_leadership()
    with pytest.raises(LookupError, match="instance-leadership"):
        leadership.acquire_leadership(AcquireLeadership(lambda: None))
    with pytest.raises(ValueError, match="signed 64-bit"):
        create_postgres_lock_factory(2**63)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    with pytest.raises(RuntimeError, match="DATABASE_URL"):
        await create_postgres_lock_factory(1)()
    calls = 0
    waited = asyncio.Event()
    secret = uuid4().hex

    async def fail_connect():
        nonlocal calls
        calls += 1
        if calls == 2:
            waited.set()
        raise RuntimeError(secret)

    provider = PostgresLeadership(fail_connect, retry_ms=0)
    leadership.set_provider(provider)
    assert leadership.get_provider() is provider and leadership.has_provider()
    try:
        leadership.acquire_leadership(AcquireLeadership(lambda: None))
        leadership.acquire_leadership(AcquireLeadership(lambda: None))
        await asyncio.wait_for(waited.wait(), timeout=1)
    finally:
        await leadership.release_leadership()
    assert calls == 2 and leadership.state() == "stopped" and not leadership.is_leader()
    leaked = secret in caplog.text
    assert not leaked


async def test_live_lock_is_session_scoped_and_unlock_is_idempotent(pg_dsn):
    lock_id = -randbelow(2**62) - 1
    first_conn, second_conn = await asyncio.gather(
        asyncpg.connect(pg_dsn), asyncpg.connect(pg_dsn)
    )
    first = PgLeaderLockSession(first_conn, lock_id)
    second = PgLeaderLockSession(second_conn, lock_id)
    try:
        assert await first.try_lock()
        assert await first.try_lock()
        assert not await second.try_lock()
        assert (
            await first_conn.fetchval("SELECT current_setting('idle_session_timeout')")
            == "15s"
        )
        await first.release()
        await first.release()
        assert first_conn.is_closed() and await second.try_lock()
    finally:
        await asyncio.gather(first.release(), second.release())
    assert second_conn.is_closed()


async def test_live_leadership_failover_and_reacquisition_after_connection_loss(pg_dsn):
    lock_id = -randbelow(2**62) - 1
    primary_connections = []
    first_acquired = asyncio.Queue()
    first_lost = asyncio.Event()
    finish_demoting = asyncio.Event()
    second_acquired = asyncio.Event()

    async def connect_primary(url, ssl):
        connection = await asyncpg.connect(url, ssl=ssl, timeout=3)
        primary_connections.append(connection)
        return connection

    first = PostgresLeadership(
        create_postgres_lock_factory(
            lock_id, connection_string=pg_dsn, connect=connect_primary, heartbeat_ms=50
        ),
        lock_id=lock_id,
        retry_ms=50,
    )
    second = PostgresLeadership(
        create_postgres_lock_factory(lock_id, connection_string=pg_dsn),
        lock_id=lock_id,
        retry_ms=50,
    )

    def acquired():
        first_acquired.put_nowait(len(primary_connections))

    async def demote():
        assert not first.is_leader() and first.state() == "follower"
        first_lost.set()
        await finish_demoting.wait()

    app = from_environment(
        SQLitePool(":memory:"), [], providers={"instance-leadership": first}
    )
    async with app.router.lifespan_context(app):
        leadership = InstanceLeadership(app.state.bonds)
        leadership.acquire_leadership(AcquireLeadership(acquired, demote))
        try:
            assert await asyncio.wait_for(first_acquired.get(), timeout=3) == 1
            assert leadership.is_leader()
            second.acquire(AcquireLeadership(second_acquired.set))
            await asyncio.sleep(0.1)
            assert second.state() == "follower" and not second_acquired.is_set()
            primary_connections[0].terminate()
            await asyncio.wait_for(first_lost.wait(), timeout=3)
            await asyncio.wait_for(second_acquired.wait(), timeout=3)
            assert second.is_leader() and not leadership.is_leader()
            assert len(primary_connections) == 1
            await second.release()
            finish_demoting.set()
            assert await asyncio.wait_for(first_acquired.get(), timeout=3) == 2
            assert leadership.is_leader() and second.state() == "stopped"
        finally:
            finish_demoting.set()
            await second.release()
    assert first.state() == "stopped" and all(
        connection.is_closed() for connection in primary_connections
    )


async def test_release_can_be_requested_from_acquisition_hook():
    released = asyncio.Event()
    finished = asyncio.Event()

    class Lock:
        def on_lost(self, callback):
            pass

        async def try_lock(self):
            return True

        async def release(self):
            released.set()

    async def connect():
        return Lock()

    provider = PostgresLeadership(connect)

    async def acquired():
        await provider.release()
        finished.set()

    provider.acquire(AcquireLeadership(acquired))
    await asyncio.wait_for(finished.wait(), timeout=1)
    assert released.is_set() and provider.state() == "stopped"
