"""Authorized SQLite database browsing and bounded query execution."""

import os
import sqlite3
from uuid import uuid4

import pytest

from molecule_api.database_remote import (
    RemoteDbError,
    connect_remote,
    is_mutating,
    sqlite_file_within,
)


async def _compare_original(run_original_database, payload, result, table):
    directory = os.getenv("MOLECULE_TEST_REMOTE_DATABASE_JS_DIR")
    if not directory:
        return
    original = await run_original_database("remote", """
        const remote = await provider.connectRemote(data.config, {}, {
          sqliteRoots:data.roots, allowPrivateNetworks:true,
        });
        try {
          const {executionTimeMs, ...result} = await remote.runQuery(data.sql, [0], {maxRows:data.limit});
          if (data.config.type === 'sqlite') {
            result.columns = result.columns.map(({name}) => ({name}));
          }
          const table = await remote.describeTable(data.schema, data.table);
          let denied;
          try { await remote.runQuery('UPDATE fixture SET id = 0'); }
          catch (error) { denied = error.code; }
          await remote.disconnect();
          let disconnected;
          try { await remote.listSchemas(); }
          catch (error) { disconnected = error.code; }
          console.log(JSON.stringify({result,table,denied,disconnected}));
        } finally { await remote.disconnect(); }
        """, payload, fixtures=(directory,))
    assert original == {
        "result": {key: value for key, value in result.items() if key != "executionTimeMs"},
        "table": table,
        "denied": "readonly-violation",
        "disconnected": "not-connected",
    }


@pytest.fixture
def fixture_db(tmp_path):
    data = tmp_path / "data"
    data.mkdir()
    path = data / "fixture.sqlite"
    connection = sqlite3.connect(path)
    try:
        connection.executescript("""
          CREATE TABLE parent (id INTEGER PRIMARY KEY);
          CREATE TABLE "child with spaces" (
             id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id),
             label TEXT NOT NULL DEFAULT 'new'
          );
          CREATE INDEX child_label ON "child with spaces"(label);
          CREATE VIEW child_view AS SELECT * FROM "child with spaces";
          INSERT INTO parent VALUES (1);
          INSERT INTO "child with spaces" VALUES (1, 1, 'first'), (2, 1, 'second'), (3, 1, 'third');
        """)
    finally:
        connection.close()
    return path, data


def test_remote_sqlite_uses_resolved_allowed_roots_and_conservative_sql_classification(
    fixture_db, tmp_path
):
    path, data = fixture_db
    outside = tmp_path / "private.sqlite"
    outside.touch()
    intruder = data / "link.sqlite"
    intruder.symlink_to(outside)
    assert sqlite_file_within(str(path), [data]) == str(path)
    assert sqlite_file_within(":memory:", []) == ":memory:"
    for target in (outside, intruder):
        with pytest.raises(RemoteDbError) as error:
            sqlite_file_within(str(target), [data])
        assert error.value.code == "invalid-config"
    assert is_mutating("-- documentation\nUPDATE child SET label = ?")
    assert not is_mutating("/* comment */ SELECT 'UPDATE' AS value")


async def test_remote_sqlite_introspection_limits_readonly_and_disconnect(fixture_db, run_original_database):
    path, data = fixture_db
    db = await connect_remote(
        {"url": str(path), "type": "sqlite", "readonly": True}, sqlite_roots=[data]
    )
    assert await db.list_schemas() == [{"name": "main"}]
    assert await db.list_tables() == [
        {"schema": "main", "name": "child with spaces", "type": "table"},
        {"schema": "main", "name": "child_view", "type": "view"},
        {"schema": "main", "name": "parent", "type": "table"},
    ]
    described = await db.describe_table("main", "child with spaces")
    assert described["columns"][0]["primaryKey"]
    assert described["columns"][2] == {
        "name": "label",
        "dataType": "TEXT",
        "nullable": False,
        "primaryKey": False,
        "defaultValue": "'new'",
    }
    assert described["indexes"] == [
        {"name": "child_label", "unique": False, "columns": ["label"]}
    ]
    assert described["foreignKeys"] == [
        {
            "name": "fk_0",
            "columns": ["parent_id"],
            "referencedTable": "parent",
            "referencedColumns": ["id"],
        }
    ]
    result = await db.run_query(
        'SELECT label FROM "child with spaces" WHERE id > ? ORDER BY id',
        [0],
        {"maxRows": 2},
    )
    assert result["rows"] == [{"label": "first"}, {"label": "second"}]
    assert (
        result["columns"] == [{"name": "label"}]
        and result["rowCount"] == 2
        and result["truncated"]
    )
    with pytest.raises(RemoteDbError) as denied:
        await db.run_query('UPDATE "child with spaces" SET label = ?', ["updated"])
    assert denied.value.code == "readonly-violation"
    with pytest.raises(RemoteDbError) as missing:
        await db.describe_table("main", "absent")
    assert missing.value.code == "table-not-found"
    await db.disconnect()
    await db.disconnect()
    with pytest.raises(RemoteDbError) as disconnected:
        await db.list_tables()
    assert disconnected.value.code == "not-connected"
    await _compare_original(run_original_database, {
        "config": {"url": str(path), "type": "sqlite", "readonly": True},
        "roots": [str(data)], "schema": "main", "table": "child with spaces",
        "sql": 'SELECT label FROM "child with spaces" WHERE id > ? ORDER BY id', "limit": 2,
    }, result, described)


async def test_remote_sqlite_timeout_and_writable_parameters(fixture_db):
    path, data = fixture_db
    db = await connect_remote({"url": str(path), "type": "sqlite"}, sqlite_roots=[data])
    try:
        query = (
            "WITH RECURSIVE numbers(value) AS (VALUES (0) UNION ALL SELECT value + 1 FROM numbers WHERE value < 200000) "
            "SELECT sum(value) FROM numbers"
        )
        with pytest.raises(RemoteDbError) as error:
            await db.run_query(query, options={"timeoutMs": 0.5})
        assert error.value.code == "timeout"
        updated = await db.run_query(
            'UPDATE "child with spaces" SET label = ? WHERE id = ?', ["new fixture", 1]
        )
        assert updated["rowCount"] == 1
        rows = await db.run_query('SELECT label FROM "child with spaces" WHERE id = 1')
        assert rows["rows"] == [{"label": "new fixture"}]
    finally:
        await db.disconnect()


@pytest.mark.skipif(
    not os.getenv("MOLECULE_TEST_POSTGRESQL_URL"), reason="Local PostgreSQL is opt-in"
)
async def test_remote_postgres_pinned_target_metadata_row_cap_and_timeouts(run_original_database):
    pytest.importorskip("psycopg")
    from molecule_api.bonds.postgresql import PostgreSQLPool

    url = os.environ["MOLECULE_TEST_POSTGRESQL_URL"]
    settings = {"url": url, "type": "postgresql", "readonly": True}
    with pytest.raises(RemoteDbError) as refused:
        await connect_remote(settings)
    assert refused.value.code == "refused-target"
    schema = "remote_fixture_" + uuid4().hex
    local = PostgreSQLPool(url, max_size=2)
    await local.open()
    try:
        await local.migrate(
            [
                f'''
        CREATE SCHEMA "{schema}";
        CREATE TABLE "{schema}"."parent" (id INTEGER PRIMARY KEY);
        CREATE TABLE "{schema}"."child" (
            id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES "{schema}"."parent"(id),
            title VARCHAR(40) DEFAULT 'new' NOT NULL
        );
        CREATE INDEX child_title ON "{schema}"."child"(title);
        CREATE VIEW "{schema}"."preview" AS SELECT title FROM "{schema}"."child";
        INSERT INTO "{schema}"."parent" VALUES (1);
        INSERT INTO "{schema}"."child" VALUES (1, 1, 'first'), (2, 1, 'second'), (3, 1, 'third');
        '''
            ]
        )
        db = await connect_remote(settings, allow_private_networks=True)
        try:
            assert any(item["name"] == schema for item in await db.list_schemas())
            assert await db.list_tables(schema) == [
                {"schema": schema, "name": "child", "type": "table"},
                {"schema": schema, "name": "parent", "type": "table"},
                {"schema": schema, "name": "preview", "type": "view"},
            ]
            table = await db.describe_table(schema, "child")
            assert (
                table["columns"][0]["primaryKey"]
                and table["columns"][2]["dataType"] == "character varying(40)"
            )
            assert table["foreignKeys"][0]["referencedTable"] == "parent"
            assert table["foreignKeys"][0]["referencedSchema"] == schema
            assert {row["name"] for row in table["indexes"]} == {
                "child_pkey",
                "child_title",
            }
            results = await db.run_query(
                f'SELECT title FROM "{schema}"."child" WHERE id > $1 ORDER BY id',
                [0],
                {"maxRows": 2},
            )
            assert results["columns"][0]["name"] == "title"
            assert results["rows"] == [{"title": "first"}, {"title": "second"}]
            assert results["rowCount"] == 3 and results["truncated"]
            await _compare_original(run_original_database, {
                "config": settings, "schema": schema, "table": "child",
                "sql": f'SELECT title FROM "{schema}"."child" WHERE id > $1 ORDER BY id', "limit": 2,
            }, results, table)
            with pytest.raises(RemoteDbError) as denied:
                await db.run_query(
                    f'UPDATE "{schema}"."child" SET title = $1', ["updated"]
                )
            assert denied.value.code == "readonly-violation"
            with pytest.raises(RemoteDbError) as timeout:
                await db.run_query("SELECT pg_sleep(0.5)", options={"timeoutMs": 20})
            assert timeout.value.code == "timeout"
            assert (await db.run_query("SELECT 1 AS ready"))["rows"] == [{"ready": 1}]
        finally:
            await db.disconnect()
    finally:
        await local.query(f'DROP SCHEMA "{schema}" CASCADE')
        await local.close()


@pytest.mark.skipif(
    not os.getenv("MOLECULE_TEST_MYSQL_URL"), reason="Local MySQL is opt-in"
)
async def test_remote_mysql_pinned_target_metadata_and_readonly_queries(run_original_database):
    pytest.importorskip("pymysql")
    from urllib.parse import unquote, urlsplit

    from molecule_api.bonds.mysql import MySqlPool

    url = os.environ["MOLECULE_TEST_MYSQL_URL"]
    database = unquote(urlsplit(url).path.removeprefix("/"))
    config = {"url": url, "type": "mysql", "readonly": True}
    with pytest.raises(RemoteDbError) as refused:
        await connect_remote(config)
    assert refused.value.code == "refused-target"
    parent, child = (f"remote_fixture_{uuid4().hex}" for _ in range(2))
    local = MySqlPool(url)
    await local.open()
    try:
        await local.migrate(
            [
                f'''
        CREATE TABLE "{parent}" (id INTEGER PRIMARY KEY);
        CREATE TABLE "{child}" (id INTEGER PRIMARY KEY,
            parent_id INTEGER REFERENCES "{parent}"(id), label VARCHAR(40) DEFAULT 'unknown' NOT NULL);
        CREATE INDEX child_label ON "{child}" (label);
        INSERT INTO "{parent}" VALUES (1);
        INSERT INTO "{child}" VALUES (1, 1, 'first'), (2, 1, 'second');
        '''
            ]
        )
        remote = await connect_remote(config, allow_private_networks=True)
        try:
            assert any(row["name"] == database for row in await remote.list_schemas())
            assert {parent, child} <= {
                row["name"] for row in await remote.list_tables()
            }
            described = await remote.describe_table(database, child)
            assert described["columns"][0]["primaryKey"]
            assert described["columns"][2]["defaultValue"] == "unknown"
            assert {row["name"] for row in described["indexes"]} >= {
                "PRIMARY",
                "child_label",
            }
            assert described["foreignKeys"][0]["referencedTable"] == parent
            reply = await remote.run_query(
                f"SELECT label FROM `{child}` WHERE id > ? ORDER BY id",
                [0],
                {"maxRows": 1},
            )
            assert reply["rows"] == [{"label": "first"}] and reply["truncated"]
            assert reply["rowCount"] == 1
            await _compare_original(run_original_database, {
                "config": config, "schema": database, "table": child,
                "sql": f"SELECT label FROM `{child}` WHERE id > ? ORDER BY id", "limit": 1,
            }, reply, described)
            with pytest.raises(RemoteDbError) as denied:
                await remote.run_query(
                    f"UPDATE `{child}` SET label = ?", ["not allowed"]
                )
            assert denied.value.code == "readonly-violation"
            assert (await remote.run_query("SELECT 1 AS ready"))["rows"] == [
                {"ready": 1}
            ]
        finally:
            await remote.disconnect()
    finally:
        await local.query(f'DROP TABLE IF EXISTS "{child}"')
        await local.query(f'DROP TABLE IF EXISTS "{parent}"')
        await local.close()
