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
from molecule_api.bonds.mysql import MySqlError, MySqlPool, _bound, _MySqlSyntax, create_pool
from molecule_api.bonds.mysql_ddl import UnsupportedMySqlSchema, translate_ddl
from molecule_api.database import DatabaseConfig, DataStore
from molecule_api.default_bonds import DefaultBonds
from molecule_api.migrations import MIGRATION_LEDGER, create_migrator
from molecule_api.server import USER, create_app

_DSN = os.getenv("MOLECULE_TEST_MYSQL_URL")
_LIVE = pytest.mark.skipif(not _DSN, reason="Live MySQL is opt-in")
_ADMIN_DSN = os.getenv("MOLECULE_TEST_MYSQL_ADMIN_URL")


@_LIVE
async def test_live_mysql_shares_typed_rows_and_transactions_with_original(run_original_database):
    directory = os.getenv("MOLECULE_TEST_MYSQL_JS_DIR")
    if not directory:
        pytest.skip("The pinned Node MySQL dependency fixture is unavailable")
    fixtures = directory, os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR")
    table = f"cross_runtime_{uuid4().hex}"
    pool = MySqlPool(_DSN)
    sql = f"SELECT id, payload, enabled, amount FROM {table} ORDER BY id"
    probes = [
        ("SELECT ?? AS ?? FROM ?? WHERE id = ?", ("amount", "alias_%", table, 1)),
        ("SELECT /*!80000 $1 + */ 3 AS amount", (6,)),
        ("SELECT /*!999999 $2 + */ $1 AS amount", (10,)),
    ]
    args = {"url": _DSN, "table": table, "sql": sql, "probes": probes}
    from_node = {"id": 1, "payload": {"source": "node"}, "enabled": True, "amount": 42}
    from_python = {"id": 2, "payload": {"source": "python"}, "enabled": False, "amount": 43}
    try:
        await pool.query(
            f'CREATE TABLE "{table}" (id INT PRIMARY KEY, payload JSON, enabled BOOLEAN, amount INT)'
        )
        original = await run_original_database("mysql", """
            const pool = provider.createPool({connectionString:data.url});
            const insert = `INSERT INTO ${data.table} VALUES ($1, $2, $3, $4)`;
            try {
              const discarded = await pool.transaction();
              await discarded.query(insert, [99, null, false, 0]);
              await discarded.rollback();
              const result = await pool.query(insert, [1, {source:'node'}, true, 42]);
              const {rows} = await pool.query(data.sql);
              const probes = [];
              for (const [sql,params] of data.probes) probes.push((await pool.query(sql,params)).rows);
              console.log(JSON.stringify({rows, affected:result.rowCount, probes}));
            } finally { await pool.end(); }
            """, args, fixtures=fixtures)
        assert original == {
            "rows": [from_node], "affected": 1,
            "probes": [[{"alias_%": 42}], [{"amount": 9}], [{"amount": 10}]],
        }
        assert (await pool.query(sql)).rows == original["rows"]
        assert [(await pool.query(text, params)).rows for text, params in probes] == original["probes"]
        # PyMySQL uses the text protocol. A bound value containing a comment
        # terminator must still arrive as data after the server parses the SQL.
        value = "closing */ comment"
        assert (await pool.query("SELECT /*!80000 $1 AS */ value", (value,))).rows == [
            {"value": value},
        ]
        async with pool.transaction():
            await pool.query(
                f'INSERT INTO "{table}" VALUES ($1, $2, $3, $4)', tuple(from_python.values())
            )
        with pytest.raises(ValueError, match="discard fixture row"):
            async with pool.transaction():
                await pool.query(f'INSERT INTO "{table}" (id) VALUES (100)')
                raise ValueError("discard fixture row")
        reopened = await run_original_database("mysql", """
            const pool = provider.createPool({connectionString:data.url});
            try {
              const result = await pool.query(data.sql);
              console.log(JSON.stringify(result));
            } finally { await pool.end(); }
            """, args, fixtures=fixtures)
        assert reopened["rows"] == [from_node, from_python]
        assert reopened["rowCount"] == 2
        result = await pool.query(sql)
        assert result.rows == reopened["rows"]
        assert [{"name": field.name, "dataTypeID": field.data_type_id}
                for field in result.fields] == reopened["fields"]
    finally:
        try:
            await pool.query(f'DROP TABLE IF EXISTS "{table}"')
        finally:
            await pool.close()


def test_mysql_placeholders_and_ddl_are_literal_aware():
    sql, bound = _bound(
        "SELECT $2 AS b, '$4 ? 20%' AS label, $1 AS a, $2 AS c", ("first", "second")
    )
    assert sql == "SELECT %s AS b, '$4 ? 20%%' AS label, %s AS a, %s AS c"
    assert bound == ("second", "first", "second")
    assert _bound("SELECT ?? FROM ?? WHERE ?? = ?", ("a`b", "db.table", "c", 1)) == (
        "SELECT `a``b` FROM `db`.`table` WHERE `c` = %s", (1,),
    )
    assert _bound("SELECT $1 # $2 ?", (1,)) == ("SELECT %s # $2 ?", (1,))
    assert _bound("SELECT /*!80000 $2 + */ $1", (2, 3), _MySqlSyntax(version=80400)) == (
        "SELECT /*!80000 3 + */ %s", (2,),
    )
    with pytest.raises(ValueError, match="supplied parameters"):
        _bound("SELECT ?", (1, 2))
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
            await lease.query("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'")
            value = await lease.query(r"SELECT 'C:\' AS path, CAST($1 AS SIGNED) AS id", (4,))
            assert value.rows == [{"path": "C:\\", "id": 4}]
            await lease.query("SET SESSION autocommit = 0")
        assert (await pool.query("SELECT @@SESSION.autocommit AS enabled")).rows == [{"enabled": 1}]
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
async def test_live_mysql_migrates_an_existing_typescript_ledger(tmp_path):
    address = urlsplit(_ADMIN_DSN)
    if address.hostname not in {"localhost", "127.0.0.1", "::1"}:
        pytest.skip("Database provisioning requires the disposable loopback fixture")
    schema = f"py-typescript-ledger-{uuid4().hex}"
    isolated = urlunsplit(address._replace(path=f"/{schema}"))
    pool = MySqlPool(isolated, min_size=0)
    admin = MySqlPool(_ADMIN_DSN)
    (tmp_path / "py-001.sql").write_text('INSERT INTO "py-rows" VALUES (1);')
    (tmp_path / "py-002.sql").write_text('INSERT INTO "py-rows" VALUES (2);')
    migrate = create_migrator(pool, tmp_path)
    try:
        await pool.open_for_migrations()
        await pool.query(
            f'CREATE TABLE "{MIGRATION_LEDGER}" '
            '("file" VARCHAR(255) PRIMARY KEY, "applied_at" VARCHAR(40) NOT NULL)'
        )
        await pool.query('CREATE TABLE "py-rows" (id INT PRIMARY KEY)')
        await pool.query('INSERT INTO "py-rows" VALUES (1)')
        await pool.query(
            f'INSERT INTO "{MIGRATION_LEDGER}" ("file", "applied_at") VALUES ($1, $2)',
            ("py-001.sql", "2026-01-01T12:00:00.000Z"),
        )
        started = datetime.now(UTC).replace(microsecond=0)
        await migrate()
        await migrate()
        rows = (await pool.query('SELECT id FROM "py-rows" ORDER BY id')).rows
        assert rows == [{"id": 1}, {"id": 2}]
        history = (
            await pool.query(
                f'SELECT "file", "applied_at" FROM "{MIGRATION_LEDGER}" ORDER BY "file"'
            )
        ).rows
        assert history[0] == {"file": "py-001.sql", "applied_at": "2026-01-01T12:00:00.000Z"}
        assert history[1]["file"] == "py-002.sql"
        completed = datetime.fromisoformat(history[1]["applied_at"]).replace(tzinfo=UTC)
        assert started <= completed <= datetime.now(UTC)
    finally:
        await pool.close()
        try:
            await admin.query(f'DROP DATABASE IF EXISTS "{schema}"')
        finally:
            await admin.close()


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
