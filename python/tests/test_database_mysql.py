"""MySQL dialect, migrations, leases, and authenticated ASGI sessions."""

import os
import secrets
from datetime import UTC, datetime
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

pytest.importorskip("aiomysql")

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.mysql import MySqlError, MySqlPool, _bound
from molecule_api.bonds.mysql_ddl import UnsupportedMySqlSchema, translate_ddl
from molecule_api.database import DataStore
from molecule_api.server import USER, create_app

_DSN = os.getenv("MOLECULE_TEST_MYSQL_URL")
_LIVE = pytest.mark.skipif(not _DSN, reason="Live MySQL is opt-in")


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
async def test_live_mysql_tables_returning_rollbacks_and_referential_actions():
    events = []
    pool = MySqlPool(_DSN, max_size=2, on_failure=events.append)
    await pool.open()
    store = DataStore(pool)
    parent, child = (f"fixture_{uuid4().hex}" for _ in range(2))
    sql = f'''
      CREATE TABLE IF NOT EXISTS "{parent}" ("id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        "label" VARCHAR(100) UNIQUE, "payload" JSONB DEFAULT '{{}}', "created" TIMESTAMPTZ DEFAULT now());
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
        row = await store.update(parent, {"label": "updated"}, id=created["id"])
        assert row["label"] == "updated"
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
