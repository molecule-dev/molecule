"""Native DuckDB behavior and MotherDuck's credential and driver contract."""

import asyncio
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

duckdb = pytest.importorskip("duckdb")

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.duckdb import DuckDbPool, UnsupportedDuckDbSchema
from molecule_api.bonds.motherduck import MotherDuckPool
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
        assert (
            await pool.query(
                "UPDATE sample SET props = $1 WHERE id = $2 RETURNING id, props",
                (props, one),
            )
        ).rows == [{"id": one, "props": props}]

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
            {"props": {"text": "jsonb;"}}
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
    with pytest.raises(ValueError, match="MOTHERDUCK_TOKEN"):
        await pool.open()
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
