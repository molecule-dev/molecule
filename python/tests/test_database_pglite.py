"""Run the original embedded PGlite engine through its private socket."""

import asyncio
import os
import secrets
import subprocess
import sys
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

pytest.importorskip("psycopg")

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.pglite import PGlitePool
from molecule_api.database import DataStore
from molecule_api.default_bonds import DefaultBonds
from molecule_api.migrations import MIGRATION_LEDGER
from molecule_api.server import USER, create_app

requires_pglite_engine = pytest.mark.skipif(
    not os.getenv("PGLITE_NODE_PACKAGES"), reason="PGlite Node engine is opt-in"
)


def test_pglite_scaffold_requires_only_its_selected_driver():
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            (
                "import sys; sys.modules['asyncpg'] = None; "
                "from molecule_api.default_bonds import DefaultBonds; "
                "assert DefaultBonds().setup('database-pglite').database.provider == 'pglite'"
            ),
        ],
        check=False,
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, "The PGlite scaffold loaded an unselected database driver"


@requires_pglite_engine
async def test_pglite_persists_data_and_serializes_private_leases(tmp_path):
    path = tmp_path / "nested" / "pglite"
    database = PGlitePool(str(path))
    assert database.data_dir is None
    await database.open()
    assert database.data_dir == str(path.resolve())
    store = DataStore(database)
    try:
        await database.migrate(
            ["CREATE TABLE events (id UUID PRIMARY KEY, details JSONB NOT NULL)"]
        )
        one, two = str(uuid4()), str(uuid4())
        async with database.transaction() as lease:
            event = await store.create(
                "events", {"id": one, "details": {"scope": ["private"]}}
            )
            assert event == {"id": one, "details": {"scope": ["private"]}}
            with pytest.raises(ValueError, match="rollback fixture"):
                async with database.transaction():
                    await store.create("events", {"id": two, "details": {}})
                    raise ValueError("rollback fixture")
        with pytest.raises(RuntimeError, match="lease"):
            await lease.query("SELECT 1")
        blocked = PGlitePool(str(path))
        with pytest.raises(RuntimeError, match="using the data directory"):
            await blocked.open()
        version = (await database.query("SELECT version() AS engine")).rows[0]["engine"]
        assert "PostgreSQL" in version
    finally:
        await database.close()

    restarted = PGlitePool(str(path))
    await restarted.open()
    try:
        assert (await restarted.query("SELECT id FROM events")).rows == [{"id": one}]
    finally:
        await restarted.close()


@requires_pglite_engine
async def test_pglite_lease_deadline_cleanup_and_simple_query_protocol():
    pool = PGlitePool("memory://", acquire_timeout=0.02)
    try:
        assert pool.stats() == {"total": 0, "idle": 0, "waiting": 0}
        await pool.exec("CREATE TABLE records (id BIGINT); INSERT INTO records VALUES (9223372036854775807);")
        assert pool.data_dir == "memory://"
        assert (await pool.query("SELECT id FROM records")).rows == [{"id": "9223372036854775807"}]
        async with pool.connect() as lease:
            assert pool.stats() == {"total": 1, "idle": 0, "waiting": 0}
            with pytest.raises(TimeoutError, match="waiting for the PGlite connection"):
                await asyncio.create_task(pool.query("SELECT 1"))
            assert pool.stats()["waiting"] == 0
            await lease.query("BEGIN")
            await lease.query("INSERT INTO records VALUES ($1)", (10,))
        assert (await pool.query("SELECT COUNT(*) AS count FROM records")).rows == [{"count": "1"}]
        with pytest.raises(RuntimeError, match=r"Use pool\.connect"):
            await pool.query("BEGIN")
        with pytest.raises(RuntimeError, match=r"Use pool\.connect"):
            await pool.exec("BEGIN; DELETE FROM records;")
        assert (await pool.query("SELECT COUNT(*) AS count FROM records")).rows == [{"count": "1"}]
        assert pool.stats() == {"total": 1, "idle": 1, "waiting": 0}
        await pool.close()
        with pytest.raises(RuntimeError, match="connection is closed"):
            await pool.query("SELECT 1")
    finally:
        await pool.close()


@requires_pglite_engine
async def test_pglite_file_migrations_record_success_and_retry_failed_files(tmp_path):
    migrations = tmp_path / "migrations"
    migrations.mkdir()
    (migrations / "001.sql").write_text(
        "CREATE TABLE events (id BIGINT PRIMARY KEY); INSERT INTO events VALUES (1);"
    )
    (migrations / "002.sql").write_text(
        "INSERT INTO events VALUES (2); CREATE TABLE events (id BIGINT);"
    )
    (migrations / "003.sql").write_text("INSERT INTO events VALUES (3); INVALID SYNTAX;")
    (migrations / "004.sql").write_text("INSERT INTO missing VALUES (4);")
    (migrations / "005.sql").write_text("INSERT INTO events VALUES (5);")
    pool = PGlitePool(str(tmp_path / "data"), int8_as_string=False)
    try:
        assert {feature["support"] for feature in pool.sql_capabilities.values()} == {"native"}
        migrate = DefaultBonds(pool).create_migrator_pglite(migrations)
        with pytest.raises(ExceptionGroup, match="PGlite migration files failed") as failure:
            await migrate()
        assert [str(error).split()[1] for error in failure.value.exceptions] == ["003.sql", "004.sql"]
        assert (await pool.query("SELECT id FROM events ORDER BY id")).rows == [{"id": 1}, {"id": 5}]
        ledger = f'SELECT "file" FROM "{MIGRATION_LEDGER}" ORDER BY "file"'
        assert (await pool.query(ledger)).rows == [{"file": "001.sql"}, {"file": "005.sql"}]
        (migrations / "002.sql").write_text("INSERT INTO events VALUES (2);")
        (migrations / "003.sql").write_text("INSERT INTO events VALUES (3);")
        (migrations / "004.sql").write_text("INSERT INTO events VALUES (4);")
        await migrate()
        await migrate()
        assert (await pool.query("SELECT id FROM events ORDER BY id")).rows == [
            {"id": value} for value in range(1, 6)
        ]
        assert len((await pool.query(ledger)).rows) == 5
    finally:
        await pool.close()


@requires_pglite_engine
def test_pglite_runs_standard_auth_routes():
    bonds = BondRegistry()
    bonds.bond("database", PGlitePool("memory://"))
    key = secrets.token_hex(32)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER])) as client:
        credentials = {"username": "pglite-fixture", "password": "valid-password"}
        signup = client.post("/api/users", json=credentials)
        assert signup.status_code == 201
        headers = {"Authorization": "Bearer " + signup.json()["accessToken"]}
        assert client.get("/api/users/me", headers=headers).status_code == 200
        client.cookies.clear()
        assert client.post("/api/users/log-in", json=credentials).status_code == 200


@requires_pglite_engine
async def test_pglite_shares_persistent_tables_and_rollback_with_original_node_pool(
    tmp_path, run_original_database
):
    path = str(tmp_path / "shared-pglite")
    javascript = """
    const pool = provider.createPool({dataDir:data.path});
    try {
      if (data.setup) {
        await pool.query('CREATE TABLE journal (id INT PRIMARY KEY, details JSONB NOT NULL)');
        const tx = await pool.transaction();
        try {
          await tx.query('INSERT INTO journal VALUES ($1,$2::jsonb)', [99, '{"temporary":true}']);
        } finally { await tx.rollback(); }
        await pool.query('INSERT INTO journal VALUES ($1,$2::jsonb)', [1, '{"source":"node"}']);
      }
      const list = (await pool.query('SELECT * FROM journal ORDER BY id')).rows;
      const [{count}] = (await pool.query('SELECT COUNT(*) AS count FROM journal')).rows;
      console.log(JSON.stringify({list,count}));
    } finally { await pool.end(); }
    """
    fixtures = (os.environ["PGLITE_NODE_PACKAGES"], os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR"))
    initial = await run_original_database("pglite", javascript, {"path": path, "setup": True}, fixtures=fixtures)
    assert initial == {"list": [{"id": 1, "details": {"source": "node"}}], "count": "1"}
    database = PGlitePool(path)
    try:
        assert (await database.query("SELECT * FROM journal ORDER BY id")).rows == initial["list"]
        async with database.transaction():
            await DataStore(database).create("journal", {"id": 2, "details": {"source": "python"}})
            with pytest.raises(ValueError, match="never persisted"):
                async with database.transaction():
                    await DataStore(database).create("journal", {"id": 3, "details": {}})
                    raise ValueError("never persisted")
    finally:
        await database.close()
    reopened = await run_original_database("pglite", javascript, {"path": path, "setup": False}, fixtures=fixtures)
    assert reopened == {
        "list": [{"id": 1, "details": {"source": "node"}}, {"id": 2, "details": {"source": "python"}}],
        "count": "2",
    }
