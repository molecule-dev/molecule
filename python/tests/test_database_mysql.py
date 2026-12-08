"""MySQL dialect, migrations, leases, and authenticated ASGI sessions."""

import asyncio
import os
import secrets
from datetime import UTC, datetime
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

pytest.importorskip("aiomysql")

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.mysql import MySqlError, MySqlPool, _bound, create_pool
from molecule_api.bonds.mysql_ddl import UnsupportedMySqlSchema, translate_ddl
from molecule_api.database import DatabaseConfig, DataStore
from molecule_api.default_bonds import DefaultBonds
from molecule_api.migrations import MIGRATION_LEDGER, create_migrator
from molecule_api.server import USER, create_app

_DSN = os.getenv("MOLECULE_TEST_MYSQL_URL")
_LIVE = pytest.mark.skipif(not _DSN, reason="Live MySQL is opt-in")
_ADMIN_DSN = os.getenv("MOLECULE_TEST_MYSQL_ADMIN_URL")


def test_mysql_placeholders_and_ddl_are_literal_aware():
    sql, bound = _bound(
        "SELECT $2 AS b, '$4 ? 20%' AS label, $1 AS a, $2 AS c", ("first", "second")
    )
    assert sql == "SELECT %s AS b, '$4 ? 20%%' AS label, %s AS a, %s AS c"
    assert bound == ("second", "first", "second")
    source = """
      CREATE TABLE "child" ("id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        "parent" UUID REFERENCES "parent" ("id") ON DELETE CASCADE,
        "props" JSONB DEFAULT '{"hint":"UUID WHERE?"}',
        "stamp" TIMESTAMPTZ DEFAULT now());
      CREATE INDEX IF NOT EXISTS "lookup" ON "child" ("stamp") WHERE stamp IS NOT NULL;
    """
    table, index = translate_ddl(source)
    assert '"id" CHAR(36) PRIMARY KEY DEFAULT (UUID())' in table
    assert (
        'FOREIGN KEY ("parent") REFERENCES "parent" ("id") ON DELETE CASCADE' in table
    )
    assert 'JSON DEFAULT (\'{"hint":"UUID WHERE?"}\')' in table
    assert "DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6)" in table
    assert index == 'CREATE INDEX "lookup" ON "child" ("stamp")'
    with pytest.raises(UnsupportedMySqlSchema, match="unique partial indexes"):
        translate_ddl(
            'CREATE UNIQUE INDEX "lookup" ON "child" ("stamp") WHERE stamp IS NOT NULL;'
        )
    with pytest.raises(UnsupportedMySqlSchema, match="SET DEFAULT"):
        translate_ddl(
            'CREATE TABLE "child" ("parent" UUID REFERENCES "parent" ("id") ON DELETE SET DEFAULT);'
        )


@_LIVE
async def test_live_mysql_default_binding_and_lazy_leases(monkeypatch):
    monkeypatch.delenv("MYSQL_URL", raising=False)
    assert isinstance(DefaultBonds().setup("database-mysql").database, MySqlPool)
    address = urlsplit(_DSN)
    pool = create_pool(DatabaseConfig(
        host=address.hostname,
        port=address.port,
        user=unquote(address.username or ""),
        password=unquote(address.password or ""),
        database=address.path.lstrip("/"),
        max_size=1,
        min_size=0,
        connection_timeout_millis=150,
    ))
    try:
        assert pool.stats() == {"total": 0, "idle": 0, "waiting": 0}
        assert (await pool.query("SELECT $1 AS id", (1,))).rows == [{"id": 1}]
        async with pool.connect() as lease:
            await lease.query("START TRANSACTION")
            pending = asyncio.create_task(pool.query("SELECT 1"))
            await asyncio.sleep(0)
            assert pool.stats() == {"total": 1, "idle": 0, "waiting": 1}
            with pytest.raises(TimeoutError):
                await pending
        assert pool.stats()["waiting"] == 0
        async with pool.connect() as lease:
            assert not lease.driver.in_transaction()
        with pytest.raises(RuntimeError, match=r"Use pool\.connect"):
            await pool.query("START TRANSACTION")
        await pool.close()
        with pytest.raises(RuntimeError, match="pool is closed"):
            await pool.query("SELECT 1")
        await pool.open()
        assert (await pool.query("SELECT 1 AS active")).rows == [{"active": 1}]
    finally:
        await pool.close()


@_LIVE
async def test_live_mysql_tables_returning_rollbacks_and_referential_actions():
    events = []
    pool = MySqlPool(_DSN, max_size=2, on_failure=events.append)
    await pool.open()
    store = DataStore(pool)
    parent, child = (f"fixture_{uuid4().hex}" for _ in range(2))
    sql = f'''
      CREATE TABLE IF NOT EXISTS "{parent}" ("id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        "label" VARCHAR(100) UNIQUE, "payload" JSONB DEFAULT '{{}}', "created" TIMESTAMPTZ DEFAULT now(),
        "enabled" BOOLEAN DEFAULT false, "small" TINYINT DEFAULT 0, "raw" TEXT);
      CREATE TABLE IF NOT EXISTS "{child}" ("id" UUID PRIMARY KEY,
        "parent" UUID REFERENCES "{parent}" ("id") ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS "fixture_index" ON "{parent}" ("created") WHERE created IS NOT NULL;
    '''
    try:
        await pool.migrate([sql])
        await pool.migrate([sql])
        created = await store.create(parent, {"label": "fixture"})
        assert (
            isinstance(created["created"], datetime)
            and created["created"].tzinfo is UTC
        )
        assert (await store.create(parent, {"label": "fixture"}, unique=["label"]))[
            "id"
        ] == created["id"]
        assert created["enabled"] is False and type(created["small"]) is int
        timestamp = "2026-05-24T10:44:23.120Z"
        row = await store.update(parent, {
            "label": "updated", "created": timestamp, "raw": timestamp, "enabled": True, "small": 2,
        }, id=created["id"])
        assert row["label"] == "updated"
        assert row["created"] == datetime(2026, 5, 24, 10, 44, 23, 120000, tzinfo=UTC)
        assert row["raw"] == timestamp and row["enabled"] is True and row["small"] == 2
        async with pool.transaction() as outer:
            await store.create(child, {"id": str(uuid4()), "parent": created["id"]})
            with pytest.raises(ValueError, match="discard savepoint"):
                async with pool.transaction():
                    await store.create(
                        child, {"id": str(uuid4()), "parent": created["id"]}
                    )
                    raise ValueError("discard savepoint")
            assert await store.count(child) == 1
        with pytest.raises(RuntimeError, match="lease"):
            await outer.query("SELECT 1")
        unknown = str(uuid4())
        with pytest.raises(MySqlError) as constraint:
            await store.create(child, {"id": unknown, "parent": unknown})
        assert constraint.value.errno == 1452 and unknown not in str(constraint.value)
        assert any(event.get("code") == "MYSQL_1452" for event in events)
        assert await store.delete(parent, id=created["id"]) == 1
        assert await store.count(child) == 0
    finally:
        await pool.query(f'DROP TABLE IF EXISTS "{child}"')
        await pool.query(f'DROP TABLE IF EXISTS "{parent}"')
        await pool.close()


@_LIVE
async def test_live_mysql_migration_ledger_keeps_completed_files_and_retries(tmp_path):
    pool = MySqlPool(_DSN, max_size=2)
    table = f"migration_{uuid4().hex}"
    (tmp_path / "001.sql").write_text(f'CREATE TABLE "{table}" (id INT PRIMARY KEY, active INT);')
    (tmp_path / "002.sql").write_text(
        f'ALTER TABLE "{table}" ADD COLUMN IF NOT EXISTS active INT; '
        f'INSERT INTO "{table}" VALUES (1, 1);'
    )
    (tmp_path / "003.sql").write_text("INVALID SYNTAX;")
    (tmp_path / "004.sql").write_text(f'INSERT INTO "{table}" VALUES (4, 0);')
    migrate = create_migrator(pool, tmp_path, namespace=table)
    try:
        with pytest.raises(ExceptionGroup, match="MySQL migration files failed") as error:
            await migrate()
        assert [str(failure).split()[1] for failure in error.value.exceptions] == ["003.sql"]
        (tmp_path / "003.sql").write_text(f'INSERT INTO "{table}" VALUES (3, 0);')
        await asyncio.gather(migrate(), migrate())
        result = await pool.query(f'SELECT id, active FROM "{table}" ORDER BY id')
        assert result.rows == [{"id": 1, "active": 1}, {"id": 3, "active": 0}, {"id": 4, "active": 0}]
        result = await pool.query(
            f'SELECT "file" FROM "{MIGRATION_LEDGER}" WHERE SUBSTRING_INDEX("file", \'/\', 1) = $1',
            (table,),
        )
        assert {row["file"] for row in result.rows} == {f"{table}/{i:03}.sql" for i in range(1, 5)}
    finally:
        await pool.query(f'DROP TABLE IF EXISTS "{table}"')
        await pool.query(
            f'DELETE FROM "{MIGRATION_LEDGER}" WHERE SUBSTRING_INDEX("file", \'/\', 1) = $1',
            (table,),
        )
        await pool.close()


@pytest.mark.skipif(not _ADMIN_DSN, reason="MySQL database provisioning requires an isolated administrator")
async def test_live_mysql_migration_can_provision_an_empty_database(tmp_path):
    address = urlsplit(_ADMIN_DSN)
    if address.hostname not in {"localhost", "127.0.0.1", "::1"}:
        pytest.skip("Database provisioning requires the disposable loopback fixture")
    schema = f"migration_{uuid4().hex}"
    isolated = urlunsplit(address._replace(path=f"/{schema}"))
    pool = MySqlPool(isolated, min_size=0)
    admin = MySqlPool(_ADMIN_DSN)
    (tmp_path / "001.sql").write_text("CREATE TABLE sample (id INTEGER PRIMARY KEY);")
    try:
        await create_migrator(pool, tmp_path)()
        assert (await pool.query("SELECT COUNT(*) AS n FROM sample")).rows == [{"n": 0}]
    finally:
        await pool.close()
        try:
            await admin.query(f'DROP DATABASE IF EXISTS "{schema}"')
        finally:
            await admin.close()


@_LIVE
def test_live_mysql_scaffolds_the_core_session_routes():
    key = secrets.token_hex(32)
    registry = BondRegistry()
    registry.bond("database", MySqlPool(_DSN))
    registry.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    registry.bond("password", BcryptPassword(4))
    with TestClient(create_app(registry, [USER])) as client:
        username = "mysql-" + uuid4().hex[:16]
        credentials = {"username": username, "password": "valid-password"}
        created = client.post("/api/users", json=credentials)
        assert created.status_code == 201
        headers = {"Authorization": "Bearer " + created.json()["accessToken"]}
        assert client.get("/api/users/me", headers=headers).status_code == 200
        client.cookies.clear()
        response = client.post("/api/users/log-in", json=credentials)
        assert response.status_code == 200
        assert response.json()["accessToken"]
