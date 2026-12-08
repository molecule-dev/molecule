"""Python cases for the shared database bond CONFORMANCE.md contract."""

import asyncio
import json
import os
import shutil
import sqlite3
import ssl
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.sqlite import SQLitePool, convert_placeholders
from molecule_api.database import (
    DatabaseConfig,
    DataStore,
    MutationResult,
    normalize_find_many_options,
)
from molecule_api.database_provider import Databases
from molecule_api.migrations import create_migrator
from molecule_api.server import create_app


@pytest.fixture(params=["sqlite", "postgresql"])
async def database(request, tmp_path):
    events = []
    if request.param == "sqlite":
        pool = SQLitePool(str(tmp_path / "database.sqlite"), on_failure=events.append)
    else:
        url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
        if not url:
            pytest.skip(
                "MOLECULE_TEST_POSTGRESQL_URL is required for the live PostgreSQL bond"
            )
        from molecule_api.bonds.postgresql import PostgreSQLPool

        pool = PostgreSQLPool(url, max_size=1, on_failure=events.append)
    await pool.open()
    try:
        yield pool, events
    finally:
        await pool.close()


async def test_native_migration_capabilities_match_the_source_and_live_engine(database):
    pool, _ = database
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/database"
        / pool.provider
        / "src/capabilities.ts"
    )
    oracle = await asyncio.to_thread(
        subprocess.run,
        [
            "node",
            "--input-type=module",
            "-e",
            """
            import { pathToFileURL } from 'node:url';
            const { sqlCapabilities } = await import(pathToFileURL(process.argv[1]));
            console.log(JSON.stringify(Object.fromEntries(Object.entries(sqlCapabilities)
              .map(([name, capability]) => [name, capability.support]))));
            """,
            str(source),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=15,
    )
    supported = {name: item["support"] for name, item in pool.sql_capabilities.items()}
    assert supported == json.loads(oracle.stdout)
    assert set(supported.values()) == {"native"}

    suffix = uuid4().hex
    parents, children = f"parents_{suffix}", f"children_{suffix}"
    if isinstance(pool, SQLitePool):
        outside = SQLitePool(":memory:", foreign_keys=False)
        assert (
            outside.sql_capabilities["fk-referential-action"]["support"]
            == "unsupported"
        )
        integrity_error = sqlite3.IntegrityError
    else:
        import asyncpg

        integrity_error = asyncpg.UniqueViolationError
    try:
        await pool.migrate(
            [
                f"CREATE TABLE {parents} (id TEXT PRIMARY KEY)",
                f"""
            CREATE TABLE {children} (
                id TEXT PRIMARY KEY,
                parent_id TEXT REFERENCES {parents}(id) ON UPDATE CASCADE ON DELETE SET NULL,
                label TEXT NOT NULL,
                active INTEGER NOT NULL
            )
            """,
                f"CREATE INDEX lbl_{suffix} ON {children}(label) WHERE active = 0",
                f"CREATE UNIQUE INDEX uq_{suffix} ON {children}(label) WHERE active = 1",
            ]
        )
        await pool.query(f"INSERT INTO {parents}(id) VALUES ($1)", ("initial",))
        insert = f"INSERT INTO {children}(id, parent_id, label, active) VALUES ($1, $2, $3, $4)"
        await pool.query(insert, ("active", "initial", "label", 1))
        await pool.query(insert, ("inactive-a", "initial", "label", 0))
        await pool.query(insert, ("inactive-b", "initial", "label", 0))
        with pytest.raises(integrity_error):
            await pool.query(insert, ("duplicate", "initial", "label", 1))
        await pool.query(
            f"UPDATE {parents} SET id = $1 WHERE id = $2", ("updated", "initial")
        )
        rows = await pool.query(f"SELECT parent_id FROM {children}")
        assert rows.rows == [{"parent_id": "updated"}] * 3
        await pool.query(f"DELETE FROM {parents} WHERE id = $1", ("updated",))
        rows = await pool.query(f"SELECT parent_id FROM {children}")
        assert rows.rows == [{"parent_id": None}] * 3
    finally:
        await pool.query(f"DROP TABLE IF EXISTS {children}")
        await pool.query(f"DROP TABLE IF EXISTS {parents}")


async def test_sqlite_factory_honors_explicit_options_and_declares_optional_path(
    tmp_path,
    monkeypatch,
):
    from molecule_api.bonds.sqlite import SQLiteConfig, create_pool
    from molecule_api.project import from_environment
    from molecule_api.secrets import Secrets

    configured = tmp_path / "database.sqlite3"
    monkeypatch.setenv("SQLITE_PATH", str(configured))
    pool = create_pool(SQLiteConfig(wal_mode=False, foreign_keys=False))
    other = create_pool(SQLiteConfig(path=":memory:"))
    assert pool.path == str(configured) and other.path == ":memory:"
    assert not configured.exists() and pool.stats()["total"] == 0
    app = from_environment(pool, [])
    report = await Secrets(app.state.bonds).build_config_report(["SQLITE_PATH"])
    assert [(entry.key, entry.status, entry.required) for entry in report.entries] == [
        ("SQLITE_PATH", "set", False)
    ]
    assert str(configured) not in repr(report)
    async with app.router.lifespan_context(app):
        keys = await pool.query("PRAGMA foreign_keys")
        journal = await pool.query("PRAGMA journal_mode")
        assert keys.rows == [{"foreign_keys": 0}]
        assert journal.rows == [{"journal_mode": "delete"}]
    assert configured.is_file() and pool.stats()["total"] == 0


@pytest.mark.parametrize("provider", ["sqlite", "postgresql"])
async def test_database_factory_connects_on_demand_and_ends_cleanly(provider, tmp_path):
    if provider == "sqlite":
        from molecule_api.bonds.sqlite import SQLiteConfig, create_pool

        pool = create_pool(SQLiteConfig(path=str(tmp_path / "lazy.sqlite")))
    else:
        from molecule_api.bonds.postgresql import create_pool
        from molecule_api.database import DatabaseConfig

        dsn = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
        if not dsn:
            pytest.skip("The live PostgreSQL URL is required")
        pool = create_pool(DatabaseConfig(connection_string=dsn))
    try:
        assert pool.stats()["total"] == 0
        rows = await asyncio.gather(*(pool.query("SELECT 1 AS value") for _ in range(3)))
        assert [result.rows for result in rows] == [[{"value": 1}]] * 3
        await pool.close()
        with pytest.raises(RuntimeError, match="pool is closed"):
            await pool.query("SELECT 1")
        await pool.open()
        assert (await pool.query("SELECT 2 AS value")).rows == [{"value": 2}]
    finally:
        await pool.close()


async def test_sqlite_queue_deadline_and_discard_after_rollback_failure(tmp_path, monkeypatch):
    from molecule_api.bonds import sqlite

    pool = sqlite.SQLitePool(str(tmp_path / "queue.sqlite"))
    await pool.query("CREATE TABLE records (id INTEGER PRIMARY KEY)")
    try:
        monkeypatch.setattr(sqlite, "_QUEUE_WAIT_SECONDS", 0.02)
        async with pool.connect():
            with pytest.raises(TimeoutError, match="waiting for a SQLite connection"):
                await asyncio.create_task(pool.query("SELECT 1"))
        assert pool.stats()["waiting"] == 0

        async def failed_rollback():
            raise OSError("rollback fixture")

        with pytest.raises(OSError, match="rollback fixture"):
            async with pool.connect() as leased:
                await leased.query("BEGIN")
                await leased.query("INSERT INTO records VALUES (1)")
                monkeypatch.setattr(leased.driver.driver, "rollback", failed_rollback)
        assert pool.stats()["total"] == 0
        with pytest.raises(RuntimeError, match="pool is closed"):
            await pool.query("SELECT id FROM records")
        await pool.open()
        assert (await pool.query("SELECT id FROM records")).rows == []
    finally:
        await pool.close()


async def test_postgresql_factory_connects_with_explicit_secure_configuration():
    from molecule_api.bonds.postgresql import create_pool

    external = create_pool(DatabaseConfig(host="pg.fixture.test"))
    tls = external._tls_options()
    assert isinstance(tls, ssl.SSLContext)
    assert tls.check_hostname and tls.verify_mode == ssl.CERT_REQUIRED
    url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not url:
        pytest.skip("The fixture requires a live PostgreSQL connection.")
    target = urlsplit(url)
    settings = DatabaseConfig(
        host=target.hostname,
        port=target.port,
        database=unquote(target.path.removeprefix("/")),
        user=unquote(target.username) if target.username else None,
        password=unquote(target.password) if target.password else None,
        max_size=2,
        min_size=0,
        connection_timeout_millis=1200,
        idle_timeout_millis=1600,
    )
    if settings.password and settings.password in repr(settings):
        raise AssertionError("The config repr exposed credential material.")
    pool = create_pool(settings)
    try:
        await pool.open()
        assert pool.stats()["total"] == 0
        assert (await pool.query("SELECT current_database() AS name")).rows == [
            {"name": settings.database}
        ]
        assert pool.stats()["total"] == 1
    finally:
        await pool.close()


async def test_database_facade_checks_query_shapes_before_calling_custom_store():
    databases = Databases(BondRegistry())
    store = AsyncMock(spec=DataStore)
    databases.set_store(store)
    where = [{"field": "owner", "operator": "=", "value": "fixture"}]
    with pytest.raises(TypeError, match="options mapping"):
        await databases.find_many("records", where)
    for read in (databases.find_one, databases.count):
        with pytest.raises(TypeError, match="requires a sequence"):
            await read("records", {"where": where})
    with pytest.raises(TypeError, match="operator"):
        await databases.find_many("records", {"where": [{"field": "fixture"}]})
    with pytest.raises(TypeError, match="column names"):
        await databases.find_many("records", {"select": "owner"})
    with pytest.raises(ValueError, match="at least one WHERE"):
        await databases.update_many("records", [], {"owner": "fixture"})
    with pytest.raises(ValueError, match="at least one WHERE"):
        await databases.delete_many("records", [])
    assert store.mock_calls == []

    order = [{"field": "owner", "direction": "asc"}]
    await databases.find_many("records", {"where": where, "orderBy": order})
    store.find_many.assert_awaited_once_with(
        "records", {"where": where, "order_by": order}
    )

    # Preserve the mutation metadata already produced by a custom datastore.
    record = {"id": "fixture"}
    mutation = MutationResult(record, 0)
    store.create.side_effect = [mutation, record]
    assert await databases.create("records", record) is mutation
    assert await databases.create("records", record) == MutationResult(record, 1)


def test_database_query_shape_guards_match_original_typescript():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/core/database/src/query-guards.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript database guards are required")
    condition = {"field": "owner", "operator": "=", "value": "fixture"}
    queries = [
        {},
        {"where": [condition]},
        {"where": [condition], "orderBy": [{"field": "owner", "direction": "desc"}]},
        {"limit": 0, "offset": 1, "select": ["owner", "name"]},
        {"where": []},
        {"where": {"owner": "fixture"}},
        {"conditions": [condition]},
        {"where": [{"field": "owner"}]},
        {"where": [None]},
        {"orderBy": {"field": "owner", "direction": "asc"}},
        {"select": [""]},
        {"select": "owner"},
        [condition],
        condition,
        "unrecognized",
        None,
    ]
    oracle = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            const { assertFindManyOptions } = await import(process.argv[1]);
            const inputs = JSON.parse(readFileSync(0, 'utf8'));
            console.log(JSON.stringify(inputs.map(options => {
              try {
                assertFindManyOptions(options);
                return true;
              } catch (error) {
                if (!(error instanceof TypeError)) throw error;
                return false;
              }
            })));
            """,
            source.as_uri(),
        ],
        input=json.dumps(queries),
        env={},
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert oracle.returncode == 0, oracle.stderr
    admissible = []
    for options in queries:
        try:
            normalize_find_many_options(options)
        except TypeError:
            admissible.append(False)
        else:
            admissible.append(True)
    assert admissible == json.loads(oracle.stdout)


def test_sqlite_placeholder_lexing():
    sql = "SELECT $2, '$1', \"$4\", `$5`, [$6], $$ $7 $$, $tag$$8$tag$, $1::text, $2 -- $9\n/* $3 */"
    text, values = convert_placeholders(sql, ("first", "second"))
    assert text == sql.replace("SELECT $2", "SELECT ?").replace(
        "$1::text, $2", "?::text, ?"
    )
    assert values == ("second", "first", "second")
    assert convert_placeholders("SELECT ?", (True,)) == ("SELECT ?", (True,))
    for sql, values in (
        ("SELECT $1, ?", (1,)),
        ("SELECT $1", (1, 2)),
        ("SELECT $2", (1,)),
    ):
        with pytest.raises(ValueError):
            convert_placeholders(sql, values)


async def test_sqlite_migration_preserves_trigger_statements_and_conditional_drops(
    tmp_path,
):
    pool = SQLitePool(str(tmp_path / "wrapped.sqlite"))
    await pool.open()
    try:
        await pool.migrate(
            [
                """
            BEGIN EXCLUSIVE TRANSACTION;
            CREATE TABLE events (name TEXT, discarded TEXT);
            CREATE TABLE events_log (name TEXT);
            CREATE TRIGGER audit AFTER INSERT ON events BEGIN
                INSERT INTO events_log VALUES (NEW.name);
                INSERT INTO events_log VALUES ('trigger; END');
            END;
            ALTER TABLE events DROP COLUMN IF EXISTS missing;
            ALTER TABLE events DROP COLUMN IF EXISTS discarded;
            INSERT INTO events VALUES ('created');
            COMMIT;
        """
            ]
        )
        assert (await pool.query("SELECT name FROM events_log ORDER BY name")).rows == [
            {"name": "created"},
            {"name": "trigger; END"},
        ]
        assert [
            row["name"] for row in (await pool.query("PRAGMA table_info(events)")).rows
        ] == ["name"]
    finally:
        await pool.close()


async def test_sqlite_migration_translates_pg_casts_and_index_methods():
    pool = SQLitePool(":memory:")
    await pool.open()
    try:
        await pool.migrate(
            [
                """
                CREATE TABLE fixtures (
                    amount NUMERIC DEFAULT 1.25::numeric(5, 2),
                    tags JSON DEFAULT '[]'::pg_catalog.jsonb[],
                    stamp TEXT DEFAULT '2026-01-01'::timestamp without time zone,
                    literal TEXT DEFAULT 'value::double precision USING hash'
                );
                CREATE INDEX by_amount ON fixtures USING btree (amount);
                CREATE INDEX by_stamp ON fixtures USING hash (stamp);
                CREATE INDEX by_tags ON fixtures USING gin (tags);
                CREATE INDEX by_literal ON fixtures USING gist (literal);
                INSERT INTO fixtures DEFAULT VALUES;
                """
            ]
        )
        assert (await pool.query("SELECT * FROM fixtures")).rows == [
            {
                "amount": 1.25,
                "tags": "[]",
                "stamp": "2026-01-01",
                "literal": "value::double precision USING hash",
            }
        ]
        indexes = await pool.query(
            "SELECT name FROM sqlite_master WHERE type = 'index'"
        )
        assert {row["name"] for row in indexes.rows} == {
            "by_amount",
            "by_stamp",
            "by_tags",
            "by_literal",
        }
    finally:
        await pool.close()


def test_postgresql_tls_defaults_to_verified_remote_connections(
    monkeypatch, tmp_path, loopback_tls
):
    from molecule_api.bonds.postgresql import derive_ssl, is_local_url

    monkeypatch.delenv("PGSSLROOTCERT", raising=False)
    monkeypatch.delenv("DATABASE_SSL_REJECT_UNAUTHORIZED", raising=False)
    assert all(
        is_local_url(dsn)
        for dsn in (
            "postgresql://localhost/fixture",
            "postgresql://[::1]/fixture",
            "postgresql://127.0.0.1/fixture",
            "postgresql:///fixture?host=%2Fvar%2Frun%2Fpostgresql",
            "postgresql://db.example.test/fixture?sslmode=disable",
        )
    )
    dsn = "postgresql://db.example.test/fixture?application_name=localhost"
    assert not is_local_url(dsn)
    assert not is_local_url("postgresql://127.0.0.1,db.example.test/fixture")
    context = derive_ssl(dsn)
    assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
    monkeypatch.setenv("PGSSLROOTCERT", str(tmp_path / "loopback.crt"))
    monkeypatch.setenv("DATABASE_SSL_REJECT_UNAUTHORIZED", "false")
    private_ca = derive_ssl(dsn)
    assert private_ca.check_hostname and private_ca.verify_mode == ssl.CERT_REQUIRED
    assert private_ca.cert_store_stats()["x509"] >= 1
    monkeypatch.delenv("PGSSLROOTCERT")
    relaxed = derive_ssl(dsn)
    assert not relaxed.check_hostname and relaxed.verify_mode == ssl.CERT_NONE
    assert derive_ssl("postgresql://127.0.0.1/fixture") is False


async def test_postgresql_pool_honors_maximum_timeout_and_idle_limit(monkeypatch):
    dsn = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not dsn:
        pytest.skip(
            "A live PostgreSQL service is required for pool configuration tests"
        )
    from molecule_api.bonds.postgresql import PostgreSQLPool

    monkeypatch.setenv("DATABASE_POOL_MAX", "1")
    pool = PostgreSQLPool(dsn, min_size=0, connection_timeout=0.5, idle_timeout=0.02)
    await pool.open()
    try:
        assert pool.stats() == {"total": 0, "idle": 0, "waiting": 0}
        async with pool.connect() as lease:
            assert (await lease.query("SELECT 7 AS value")).rows == [{"value": 7}]
            with pytest.raises(TimeoutError):
                async with pool.connect():
                    pytest.fail("PostgreSQL exceeded the configured pool maximum")
            assert pool.stats() == {"total": 1, "idle": 0, "waiting": 0}
        async with asyncio.timeout(2):
            while pool.stats()["total"]:
                await asyncio.sleep(0.01)
        assert (await pool.query("SELECT 8 AS value")).rows == [{"value": 8}]
    finally:
        await pool.close()


async def test_sqlite_reconciles_only_columns_declared_by_the_table_owner(tmp_path):
    pool = SQLitePool(str(tmp_path / "ownership.sqlite"))
    owner = tmp_path / "01.sql"
    owner.write_text(
        "CREATE TABLE IF NOT EXISTS fixtures (id TEXT PRIMARY KEY); "
        "INSERT INTO fixtures VALUES ('old row');"
    )
    migrate = create_migrator(pool, tmp_path)
    try:
        await migrate()
        owner.write_text("""
            -- A comma in a comment, including text that resembles a column.
            CREATE TABLE IF NOT EXISTS fixtures (
                id TEXT PRIMARY KEY,
                "owner label" TEXT DEFAULT 'quoted, value',
                skipped TEXT NOT NULL,
                CONSTRAINT valid_id CHECK (length(id) > 0)
            );
            INSERT INTO fixtures VALUES ('must not replay', NULL, '');
        """)
        (tmp_path / "02.sql").write_text(
            "CREATE TABLE IF NOT EXISTS fixtures (id TEXT PRIMARY KEY, unrelated TEXT);"
        )
        await migrate()
        await migrate()
        assert [
            row["name"]
            for row in (await pool.query("PRAGMA table_info(fixtures)")).rows
        ] == ["id", "owner label"]
        assert (await pool.query("SELECT * FROM fixtures")).rows == [
            {"id": "old row", "owner label": "quoted, value"}
        ]
    finally:
        await pool.close()


@pytest.mark.parametrize("minimum", [0, 1])
async def test_postgresql_migrator_provisions_an_explicit_missing_database(
    tmp_path, minimum
):
    url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not url:
        pytest.skip("The disposable PostgreSQL service is unavailable")
    target = urlsplit(url)
    if target.hostname not in {"localhost", "127.0.0.1", "::1"}:
        pytest.skip("This live test provisions a database on the loopback fixture")
    import asyncpg
    from molecule_api.bonds.postgresql import PostgreSQLPool

    name = "migration_fixture_" + uuid4().hex
    query = urlencode(
        [
            (key, value)
            for key, value in parse_qsl(target.query)
            if key not in {"dbname", "database", "search_path"}
        ]
    )
    pool = PostgreSQLPool(
        urlunsplit(target._replace(path=f"/{name}", query=query)),
        min_size=minimum,
        max_size=1,
    )
    admin = await asyncpg.connect(url, database="postgres")
    try:
        (tmp_path / "01.sql").write_text(
            "CREATE TABLE initial_data (id INTEGER PRIMARY KEY)"
        )
        with pytest.raises(asyncpg.InvalidCatalogNameError):
            await pool.open()
            await pool.query("SELECT 1")
        migrate = create_migrator(pool, tmp_path)
        await asyncio.gather(migrate(), migrate())
        assert (await pool.query("SELECT current_database() AS name")).rows == [
            {"name": name}
        ]
        assert (await pool.query('SELECT "file" FROM "_molecule_migrations"')).rows == [
            {"file": "01.sql"}
        ]
    finally:
        await pool.close()
        try:
            await admin.execute(f'DROP DATABASE IF EXISTS "{name}"')
        finally:
            await admin.close()


async def test_native_binding_and_returning(database):
    pool, _ = database
    table = f"test_{uuid4().hex}"
    expression = (
        "$2::text AS second, '$4' AS literal, $$ $5 $$ AS dollar, $1::text AS first, $2::text AS repeated"
        if pool.provider == "postgresql"
        else "$2 AS second, '$4' AS literal, $1 AS first, $2 AS repeated"
    )
    result = await pool.query(f"SELECT {expression}", ("first", "second"))
    expected = {
        "second": "second",
        "literal": "$4",
        "first": "first",
        "repeated": "second",
    }
    if pool.provider == "postgresql":
        expected["dollar"] = " $5 "
    assert result.rows == [expected]
    assert result.row_count == 1
    assert (await pool.query("SELECT 1 WHERE 1 = 0")).row_count == 0
    await pool.query(
        f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, label TEXT UNIQUE)"
    )
    try:
        mutations = (
            (
                "INSERT INTO {} (id, label) VALUES ($1, $2) RETURNING label",
                (1, "first"),
                "first",
            ),
            (
                "UPDATE {} SET label = $2 WHERE id = $1 RETURNING label",
                (1, "changed"),
                "changed",
            ),
            ("DELETE FROM {} WHERE id = $1 RETURNING label", (1,), "changed"),
        )
        for statement, values, label in mutations:
            result = await pool.query(statement.format(table), values)
            assert result.rows == [{"label": label}]
            assert result.row_count == 1
            assert result.fields[0].name == "label"
    finally:
        await pool.query(f"DROP TABLE {table}")


async def test_datastore_public_conditions_and_mutations(database):
    pool, _ = database
    store = DataStore(pool)
    table = f"condition_fixture_{uuid4().hex}"
    await pool.query(
        f'CREATE TABLE "{table}" (id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner TEXT, points INT)'
    )
    try:
        for id, name, owner, points in (
            (1, r"One 50%_ready\go", "a", 10),
            (2, "One 50XYREADYzgO", "a", 20),
            (3, "Two", "b", 30),
            (4, "Three", None, 40),
        ):
            assert (
                await store.create(
                    table, {"id": id, "name": name, "owner": owner, "points": points}
                )
            )["id"] == id
        owner = {"field": "owner", "operator": "=", "value": "a"}
        like = {"field": "name", "operator": "like", "value": "one%"}
        ilike = {"field": "name", "operator": "ilike", "value": r"50%_READY\gO"}
        assert await store.count(table, [owner, like]) == 2
        item = await store.find_one(table, [owner, ilike])
        assert item and item["id"] == 1
        assert (await store.find_by_id(table, 2))["points"] == 20
        assert await store.find_many(
            table,
            {
                "where": [{"field": "points", "operator": ">=", "value": 10}],
                "order_by": [{"field": "points", "direction": "desc"}],
                "select": ["id", "points"],
                "limit": 1,
                "offset": 1,
            },
            owner="a",
        ) == [{"id": 1, "points": 10}]
        assert (
            await store.count(table, [{"field": "owner", "operator": "is_null"}]) == 1
        )
        assert (
            await store.count(table, [{"field": "owner", "operator": "is_not_null"}])
            == 3
        )
        assert (
            await store.count(table, [{"field": "id", "operator": "in", "value": []}])
            == 0
        )
        assert (
            await store.count(
                table, [{"field": "id", "operator": "not_in", "value": []}]
            )
            == 4
        )
        assert (
            await store.count(
                table, [{"field": "id", "operator": "not_in", "value": [1, 4]}]
            )
            == 2
        )
        changed = await store.update_many(table, [owner], {"points": 11})
        assert (changed.data, changed.affected) == (None, 2)
        assert (await store.update_by_id(table, 3, {"points": 44})).data["points"] == 44
        assert (await store.update_by_id(table, 3, {})).affected == 1
        assert (await store.update_by_id(table, 33, {})).affected == 0
        with pytest.raises(TypeError, match="options mapping"):
            await store.find_many(table, [owner])
        with pytest.raises(TypeError, match="sequence"):
            await store.count(table, {"where": [owner]})
        with pytest.raises(TypeError, match="sequence of values"):
            await store.count(table, [{"field": "id", "operator": "in", "value": "3"}])
        with pytest.raises(ValueError, match="WHERE"):
            await store.delete_many(table, [])
        with pytest.raises(ValueError, match="WHERE"):
            await store.update_many(table, [], {"points": 0})
        assert (await store.delete_many(table, [owner])).affected == 2
        assert (await store.delete_by_id(table, 3)).affected == 1
        assert await store.count(table) == 1
    finally:
        await pool.query(f'DROP TABLE "{table}"')


async def test_database_bonds_expose_store_migrator_and_scoped_transactions(
    database, tmp_path
):
    pool, _ = database
    registry = BondRegistry()
    databases = Databases(registry)
    other = Databases(BondRegistry())
    assert databases.get_active_transaction() is None
    with pytest.raises(LookupError, match="set_pool"):
        databases.get_pool()
    with pytest.raises(LookupError, match="set_store"):
        databases.get_store()
    with pytest.raises(LookupError, match="set_migrator"):
        databases.get_migrator()
    databases.set_pool(pool)
    store = DataStore(pool)
    databases.set_store(store)
    app = create_app(registry)
    assert app.state.databases.get_pool() is pool
    assert app.state.store is store and databases.get_store() is store
    assert databases.has_migrator()
    assert not other.has_pool() and not other.has_store() and not other.has_migrator()

    table = f"database_access_{uuid4().hex}"
    (tmp_path / "01.sql").write_text(
        f'CREATE TABLE "{table}" (id INTEGER PRIMARY KEY);'
    )
    async with app.router.lifespan_context(app):
        await databases.run_migrations(tmp_path, namespace=f"access-{table}")

        async def insert_nested():
            lease = databases.get_active_transaction()
            assert lease is not None

            async def insert():
                assert app.state.databases.get_active_transaction() is lease
                result = await app.state.databases.create(table, {"id": 1})
                assert result.data == {"id": 1} and result.affected == 1
                return 19

            assert await app.state.databases.with_transaction(insert) == 19
            assert (await databases.query(f'SELECT id FROM "{table}"')).rows == [
                {"id": 1}
            ]
            raise RuntimeError("rollback fixture")

        try:
            with pytest.raises(RuntimeError, match="rollback fixture"):
                await databases.with_transaction(insert_nested)
            assert databases.get_active_transaction() is None
            assert await databases.count(table) == 0
            async with databases.connect() as lease:
                assert (await lease.query(f'SELECT id FROM "{table}"')).rows == []
        finally:
            await databases.query(f'DROP TABLE "{table}"')


async def test_transaction_scope_and_connection_release(database):
    pool, _ = database
    table = f"test_{uuid4().hex}"
    await pool.query(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY)")
    try:
        async with pool.transaction() as outer:
            await pool.query(f"INSERT INTO {table} VALUES ($1)", (1,))
            with pytest.raises(ValueError, match="rollback nested"):
                async with pool.transaction() as nested:
                    await nested.query(f"INSERT INTO {table} VALUES ($1)", (2,))
                    raise ValueError("rollback nested")
            with pytest.raises(RuntimeError):
                await nested.query("SELECT 1")
        with pytest.raises(RuntimeError):
            await outer.query("SELECT 1")
        with pytest.raises(ValueError, match="rollback outer"):
            async with pool.transaction() as abandoned:
                await abandoned.query(f"INSERT INTO {table} VALUES ($1)", (3,))
                raise ValueError("rollback outer")
        async with pool.connect() as dedicated:
            assert (await dedicated.query(f"SELECT id FROM {table}")).rows == [
                {"id": 1}
            ]
        with pytest.raises(RuntimeError):
            await dedicated.query("SELECT 1")
    finally:
        await pool.query(f"DROP TABLE {table}")


async def test_pool_leases_clear_open_transactions_and_track_waiters(database):
    pool, _ = database
    table = f"test_{uuid4().hex}"
    await pool.query(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY)")
    try:
        assert pool.stats() == {"total": 1, "idle": 1, "waiting": 0}
        async with pool.connect() as dedicated:
            assert pool.stats() == {"total": 1, "idle": 0, "waiting": 0}
            started = asyncio.Event()

            async def query_after_checkout():
                started.set()
                await pool.query("SELECT 1")

            waiting = asyncio.create_task(query_after_checkout())
            try:
                await started.wait()
                assert pool.stats()["waiting"] == 1
            finally:
                waiting.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await waiting
            assert pool.stats()["waiting"] == 0
            await dedicated.query("BEGIN")
            await dedicated.query(f"INSERT INTO {table} VALUES (1)")
        assert (await pool.query(f"SELECT id FROM {table}")).rows == []
        with pytest.raises(RuntimeError, match=r"Use pool\.connect"):
            await pool.query("BEGIN")
        async with pool.transaction():
            with pytest.raises(RuntimeError, match=r"Use pool\.query"):
                async with pool.connect():
                    pytest.fail(
                        "A separate checkout would leave the active transaction"
                    )
            await pool.query(f"INSERT INTO {table} VALUES (2)")
        assert (await pool.query(f"SELECT id FROM {table}")).rows == [{"id": 2}]
        assert pool.stats() == {"total": 1, "idle": 1, "waiting": 0}
    finally:
        await pool.query(f"DROP TABLE {table}")


async def test_postgresql_connection_loss_notifies_active_listeners(database):
    pool, _ = database
    if pool.provider != "postgresql":
        pytest.skip("SQLite has no physical network disconnect event")
    notifications = []
    unsubscribed = []
    lost = asyncio.Event()

    def notify(error):
        notifications.append(error)
        lost.set()

    async with pool.connect() as dedicated:
        remove = dedicated.on_connection_loss(unsubscribed.append)
        remove()
        remove()
        dedicated.on_connection_loss(notify)
        dedicated.driver.driver.terminate()
        await asyncio.wait_for(lost.wait(), timeout=2)
        assert len(notifications) == 1 and isinstance(notifications[0], ConnectionError)
        assert unsubscribed == []
        late = []
        dedicated.on_connection_loss(late.append)
        assert len(late) == 1 and isinstance(late[0], ConnectionError)
    assert (await pool.query("SELECT 1 AS value")).rows == [{"value": 1}]


async def test_commit_failure_driver_error_and_redacted_telemetry(database):
    pool, events = database
    parent, child = (f"test_{uuid4().hex}" for _ in range(2))
    await pool.query(f"CREATE TABLE {parent} (id TEXT PRIMARY KEY)")
    await pool.query(
        f"CREATE TABLE {child} (id TEXT REFERENCES {parent}(id) DEFERRABLE INITIALLY DEFERRED)"
    )
    value = "private-bound-value"
    try:
        with pytest.raises(Exception) as failed_commit:
            async with pool.transaction() as connection:
                await connection.query(f"INSERT INTO {child} VALUES ($1)", (value,))
        expected = (
            "SQLITE_CONSTRAINT_FOREIGNKEY" if pool.provider == "sqlite" else "23503"
        )
        error = failed_commit.value
        assert (
            getattr(error, "sqlite_errorname", None) or getattr(error, "sqlstate", None)
        ) == expected
        assert (await pool.query(f"SELECT id FROM {child}")).rows == []
        assert events[-1]["operation"] == "transaction"
        assert events[-1]["code"] == expected
        await pool.query(f"INSERT INTO {parent} VALUES ($1)", (value,))
        with pytest.raises(Exception) as duplicate:
            await pool.query(f"INSERT INTO {parent} VALUES ($1)", (value,))
        if pool.provider == "sqlite":
            assert isinstance(duplicate.value, sqlite3.IntegrityError)
            assert (
                duplicate.value.sqlite_errorcode == sqlite3.SQLITE_CONSTRAINT_PRIMARYKEY
            )
        else:
            assert duplicate.value.sqlstate == "23505"
        assert events[-1]["operation"] == "query"
        assert value not in str(events) and child not in str(events)
    finally:
        await pool.query(f"DROP TABLE {child}")
        await pool.query(f"DROP TABLE {parent}")


@pytest.mark.parametrize(
    ("options", "foreign_keys", "journal_mode"),
    [
        ({}, 1, "wal"),
        ({"wal_mode": False}, 1, "delete"),
        ({"foreign_keys": False}, 0, "wal"),
    ],
)
async def test_sqlite_uses_configured_pragmas(
    tmp_path, options, foreign_keys, journal_mode
):
    pool = SQLitePool(str(tmp_path / "pragmas.sqlite"), **options)
    await pool.open()
    try:
        for key, value in (
            ("foreign_keys", foreign_keys),
            ("journal_mode", journal_mode),
            ("busy_timeout", 5000),
        ):
            assert (await pool.query(f"PRAGMA {key}")).rows == [
                {key if key != "busy_timeout" else "timeout": value}
            ]
    finally:
        await pool.close()


async def test_postgresql_fields_after_schema_rollback(database):
    pool, _ = database
    if pool.provider == "sqlite":
        return
    table = f"test_{uuid4().hex}"
    await pool.query(f"CREATE TABLE {table} (id INTEGER)")
    try:
        with pytest.raises(ValueError, match="abandon schema change"):
            async with pool.transaction() as connection:
                await connection.query(f"ALTER TABLE {table} ADD COLUMN labels TEXT")
                assert [
                    field.name
                    for field in (
                        await connection.query(f"SELECT * FROM {table}")
                    ).fields
                ] == ["id", "labels"]
                raise ValueError("abandon schema change")
        fields = (await pool.query(f"SELECT * FROM {table}")).fields
        assert [(field.name, field.data_type_id) for field in fields] == [("id", 23)]
    finally:
        await pool.query(f"DROP TABLE {table}")
