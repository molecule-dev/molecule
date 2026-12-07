"""Run the original embedded PGlite engine through its private socket."""

import os
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

pytest.importorskip("psycopg")

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.pglite import PGlitePool
from molecule_api.database import DataStore
from molecule_api.server import USER, create_app

pytestmark = pytest.mark.skipif(
    not os.getenv("PGLITE_NODE_PACKAGES"), reason="PGlite Node engine is opt-in"
)


async def test_pglite_persists_data_and_serializes_private_leases(tmp_path):
    path = tmp_path / "nested" / "pglite"
    database = PGlitePool(str(path))
    await database.open()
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
