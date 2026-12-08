"""Native DuckDB behavior and MotherDuck's credential and driver contract."""

import asyncio
import json
import os
import secrets
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

duckdb = pytest.importorskip("duckdb")

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.duckdb import DuckDbPool, UnsupportedDuckDbSchema
from molecule_api.bonds.motherduck import MotherDuckPool
from molecule_api.database import DataStore
from molecule_api.default_bonds import DefaultBonds
from molecule_api.http import ApiError
from molecule_api.server import USER, create_app


async def test_duckdb_bound_native_results_and_leases(tmp_path):
    events = []
    path = tmp_path / "nested" / "db.duckdb"
    pool = DuckDbPool(str(path), acquire_timeout_ms=30, on_failure=events.append)
    await pool.open()
    try:
        result = await pool.query(
            "SELECT $2 AS second, '$4' AS literal, $1 AS first, $2 AS repeated",
            ("a", "b"),
        )
        assert result.rows == [
            {"second": "b", "literal": "$4", "first": "a", "repeated": "b"}
        ]
        assert result.row_count == 1 and result.fields[0].name == "second"
        await pool.query("CREATE TABLE sample (id UUID PRIMARY KEY, props JSON)")
        one, two = str(uuid4()), str(uuid4())
        props = {"items": [1, True]}
        assert (
            await pool.query("INSERT INTO sample VALUES ($1, $2)", (one, props))
        ).row_count == 1
        assert json.loads((
            await pool.query(
                "UPDATE sample SET props = $1 WHERE id = $2 RETURNING id, props",
                (props, one),
            )
        ).rows[0]["props"]) == props
        assert await DataStore(pool).find_by_id("sample", one) == {"id": one, "props": props}

        with pytest.raises(ValueError, match="exactly one statement"):
            await pool.query("DELETE FROM sample; SELECT $1", ("bound",))
        assert (await pool.query("SELECT count(*) AS total FROM sample")).rows == [
            {"total": 1}
        ]
        with pytest.raises(ValueError, match="rollback fixture"):
            async with pool.transaction() as lease:
                await pool.query("INSERT INTO sample VALUES ($1, NULL)", (two,))
                with pytest.raises(RuntimeError, match="nested savepoints"):
                    async with pool.transaction():
                        pytest.fail("a nested savepoint was silently accepted")
                raise ValueError("rollback fixture")
        with pytest.raises(RuntimeError, match="lease"):
            await lease.query("SELECT 1")
        assert (await pool.query("SELECT id FROM sample")).rows == [{"id": one}]
        async with pool.connect() as held:
            blocked = asyncio.create_task(pool.query("SELECT 1"))
            with pytest.raises(TimeoutError):
                await blocked
            assert (await held.query("SELECT id FROM sample")).row_count == 1
        with pytest.raises(duckdb.ConstraintException):
            await pool.query("INSERT INTO sample VALUES ($1, NULL)", (one,))
        assert any(event["error"] == "ConstraintException" for event in events)
        assert one not in repr(events)
    finally:
        await pool.close()

    reader = DuckDbPool(str(path), read_only=True)
    try:
        assert (await reader.query("SELECT id FROM sample")).rows == [{"id": one}]
        with pytest.raises(duckdb.Error):
            await reader.query("DELETE FROM sample")
    finally:
        await reader.close()


async def test_duckdb_compatible_ddl_and_file_ledger(tmp_path):
    pool = DuckDbPool(":memory:")
    source = tmp_path / "010.sql"
    try:
        source.write_text(
            """
          BEGIN;
          CREATE TABLE records (id INTEGER, label TEXT, props JSONB DEFAULT '{"text":"jsonb;"}');
          CREATE INDEX idx_label ON records USING btree (label) WHERE id > 0;
          CREATE UNIQUE INDEX unique_positive ON records (lower(label)) WHERE id > 0;
          INSERT INTO records (id, label) VALUES (1, 'Unique'), (0, 'unique'), (-1, 'unique');
          COMMIT;
        """,
            encoding="utf-8",
        )
        await pool.apply_migrations(tmp_path, namespace="fixture")
        await pool.apply_migrations(tmp_path, namespace="fixture")
        assert (
            await pool.query('SELECT "file", "namespace" FROM "_molecule_migrations"')
        ).rows == [{"file": "fixture/010.sql", "namespace": "fixture"}]
        assert (await pool.query("SELECT props FROM records WHERE id = 1")).rows == [
            {"props": '{"text":"jsonb;"}'}
        ]
        with pytest.raises(duckdb.ConstraintException):
            await pool.query("INSERT INTO records (id, label) VALUES (2, 'UNIQUE')")
        assert (await pool.query("SELECT count(*) AS total FROM records")).rows == [
            {"total": 3}
        ]
        with pytest.raises(UnsupportedDuckDbSchema, match="foreign-key actions"):
            await pool.migrate(
                [
                    "CREATE TABLE parent (id INTEGER PRIMARY KEY);",
                    "CREATE TABLE child (parent INTEGER REFERENCES parent(id) ON DELETE CASCADE)",
                ]
            )
        assert await pool.query(
            "SELECT table_name FROM information_schema.tables WHERE table_name = 'parent'"
        ) == await pool.query(
            "SELECT table_name FROM information_schema.tables WHERE FALSE"
        )
        with pytest.raises(UnsupportedDuckDbSchema, match="one transaction"):
            await pool.migrate(
                [
                    "CREATE TABLE interrupted (id INTEGER); COMMIT; CREATE TABLE partial (id INTEGER)"
                ]
            )
    finally:
        await pool.close()


async def test_duckdb_file_pools_share_checkout_lock_and_rollback(tmp_path):
    path = str(tmp_path / "shared.duckdb")
    first = DefaultBonds().setup("@molecule/api-database-duckdb", path=path).database
    second = DuckDbPool(path, acquire_timeout_ms=100)
    try:
        await first.query("CREATE TABLE fixture (id INTEGER)")
        async with first.connect() as lease:
            await lease.query("BEGIN TRANSACTION")
            await lease.query("INSERT INTO fixture VALUES (1)")
            with pytest.raises(TimeoutError):
                await second.query("SELECT id FROM fixture")
        assert (await second.query("SELECT id FROM fixture")).rows == []
        with pytest.raises(RuntimeError, match=r"Use pool\.connect"):
            await second.query("BEGIN TRANSACTION")
        assert (await second.query("SELECT id FROM fixture")).rows == []
        assert (await second.query("SELECT current_setting('memory_limit') AS memory")).rows[0]["memory"] == "953.6 MiB"
        await first.query("CREATE TABLE documents (id UUID PRIMARY KEY, title VARCHAR)")
        store = DataStore(first)
        created = await store.create("documents", {"title": "untitled"})
        assert UUID(created["id"]).version == 4
        assert await store.find_by_id("documents", created["id"]) == created
    finally:
        await second.close()
        await first.close()


@pytest.fixture
def database_node_fixtures():
    directory = os.getenv("MOLECULE_TEST_DUCKDB_JS_DIR")
    if not directory:
        pytest.skip("The pinned Node DuckDB dependency fixture is unavailable")
    return directory, os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR")


async def test_duckdb_matches_original_queries_and_reopens_same_file(
    tmp_path, run_original_database, database_node_fixtures,
):
    path = tmp_path / "cross-runtime.duckdb"
    data = {"path": str(path)}
    rows_sql = "SELECT id, quantity, payload FROM fixture ORDER BY id"
    first_row = {"id": 1, "quantity": "9007199254740993", "payload": '{"source":"node"}'}
    second_row = {"id": 2, "quantity": -12, "payload": '{"source":"python"}'}
    original = await run_original_database("duckdb", """
        const pool = provider.createPool({path:data.path});
        try {
          await pool.query('CREATE TABLE fixture (id INTEGER PRIMARY KEY, quantity BIGINT, payload JSON)');
          const discarded = await pool.transaction();
          await discarded.query('INSERT INTO fixture VALUES (99, NULL, NULL)');
          await discarded.rollback();
          const insert = await pool.query('INSERT INTO fixture VALUES ($1, $2, $3)',
            [1, 9007199254740993n, {source:'node'}]);
          const {rows:[{engine}]} = await pool.query('SELECT version() AS engine');
          const rows = await pool.query(data.sql);
          console.log(JSON.stringify({engine, affected:insert.rowCount, rows}));
        } finally { await pool.end(); }
        """, {**data, "sql": rows_sql}, fixtures=database_node_fixtures)

    assert original == {
        "engine": "v2.0.0", "affected": 1, "rows": {"rows": [first_row], "rowCount": 1},
    }
    pool = DuckDbPool(data["path"])
    try:
        assert (await pool.query("SELECT version() AS engine")).rows == [{"engine": original["engine"]}]
        assert (await pool.query(rows_sql)).rows == [first_row]
        created = await DataStore(pool).create("fixture", {
            "id": 2, "quantity": -12, "payload": {"source": "python"},
        })
        assert created == {**second_row, "payload": {"source": "python"}}
        with pytest.raises(ValueError, match="discard fixture row"):
            async with pool.transaction():
                await pool.query("INSERT INTO fixture VALUES (100, NULL, NULL)")
                raise ValueError("discard fixture row")
    finally:
        await pool.close()

    reopened = await run_original_database("duckdb", """
        const pool = provider.createPool({path:data.path, readOnly:true});
        try {
          const raw = await pool.query(data.sql);
          const store = await provider.createStore(pool).findMany('fixture',
            {orderBy:[{field:'id',direction:'asc'}]});
          console.log(JSON.stringify({raw,store}));
        } finally { await pool.end(); }
        """, {**data, "sql": rows_sql}, fixtures=database_node_fixtures)
    assert reopened == {
        "raw": {"rows": [first_row, second_row], "rowCount": 2},
        "store": [{"id": 1, "quantity": first_row["quantity"], "payload": {"source": "node"}}, created],
    }


async def test_motherduck_configuration_and_redacted_driver_failure(monkeypatch):
    import molecule_api.bonds.duckdb as implementation

    real_connect = duckdb.connect
    arguments = []

    def connect_to_fixture(path, *, config, read_only):
        arguments.append((path, config, read_only))
        return real_connect(":memory:")

    monkeypatch.setattr(implementation.duckdb, "connect", connect_to_fixture)
    monkeypatch.delenv("MOTHERDUCK_TOKEN", raising=False)
    monkeypatch.delenv("motherduck_token", raising=False)
    monkeypatch.setenv("MOTHERDUCK_DATABASE", "md:fixture")
    pool = MotherDuckPool(token_env="MOLECULE_TEST_MD_FIXTURE")
    with pytest.raises(ApiError, match="MOTHERDUCK_TOKEN") as missing:
        await pool.open()
    assert missing.value.key == "config.notConfigured" and missing.value.status == 503
    monkeypatch.setenv("MOLECULE_TEST_MD_FIXTURE", "fixture-credential")
    try:
        assert (await pool.query("SELECT 4 AS quantity")).rows == [{"quantity": 4}]
        assert arguments == [
            ("md:fixture", {"motherduck_token": "fixture-credential"}, False)
        ]
        with pytest.raises(RuntimeError, match="MotherDuck query failed") as diagnostic:
            await pool.query("SELECT * FROM token_fixture_table")
        assert "token_fixture_table" not in str(diagnostic.value)
    finally:
        await pool.close()


async def test_motherduck_matches_original_driver_boundary(
    run_original_database, database_node_fixtures, monkeypatch,
):
    original = await run_original_database("motherduck", """
        const {DuckDBInstance} = await import('@duckdb/node-api');
        const calls = [];
        const local = await DuckDBInstance.create(':memory:');
        DuckDBInstance.fromCache = async (path, options) => {
          calls.push({path, option:options.threads, authenticated:options.motherduck_token === data.credential});
          return local;
        };
        const missing = provider.createPool();
        let refused;
        try { await missing.query('SELECT 1'); }
        catch (error) { refused = error.message.includes('MOTHERDUCK_TOKEN'); }
        finally { await missing.end(); }
        process.env.MOLECULE_TEST_MD_FIXTURE = data.credential;
        process.env.MOTHERDUCK_DATABASE = 'md:environment';
        const pool = provider.createPool({connectionString:'md:explicit',
          tokenEnv:'MOLECULE_TEST_MD_FIXTURE', config:{threads:'2'}});
        try {
          const result = await pool.query('SELECT $1::BIGINT AS quantity', [12]);
          console.log(JSON.stringify({calls,refused,result}));
        } finally { await pool.end(); local.closeSync(); }
        """, {"credential": secrets.token_urlsafe(18)}, fixtures=database_node_fixtures)

    assert original == {
        "calls": [{"path": "md:explicit", "option": "2", "authenticated": True}],
        "refused": True,
        "result": {"rows": [{"quantity": 12}], "rowCount": 1},
    }
    calls = []
    real_connect = duckdb.connect
    credential = secrets.token_urlsafe(18)

    def open_local(path, *, read_only, config):
        calls.append({"path": path, "option": config.get("threads"),
                      "authenticated": config.get("motherduck_token") == credential})
        return real_connect(":memory:", read_only=read_only)

    monkeypatch.setattr(duckdb, "connect", open_local)
    monkeypatch.setenv("MOLECULE_TEST_MD_FIXTURE", credential)
    monkeypatch.setenv("MOTHERDUCK_DATABASE", "md:environment")
    pool = DefaultBonds().setup(
        "database-motherduck", connection_string="md:explicit",
        token_env="MOLECULE_TEST_MD_FIXTURE", config={"threads": "2"},
    ).database
    try:
        result = await pool.query("SELECT $1::BIGINT AS quantity", (12,))
        assert {"rows": result.rows, "rowCount": result.row_count} == original["result"]
        assert calls == original["calls"]
    finally:
        await pool.close()


def test_duckdb_serves_core_asgi_session_routes():
    database = DuckDbPool(":memory:")
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER])) as client:
        response = client.post(
            "/api/users",
            json={"username": "duck-fixture", "password": "valid-password"},
        )
        assert response.status_code == 201
        headers = {"Authorization": "Bearer " + response.json()["accessToken"]}
        assert client.get("/api/users/me", headers=headers).status_code == 200
