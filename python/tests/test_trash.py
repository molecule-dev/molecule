"""Verify trash ownership, expiry, and atomic restoration on both database bonds."""

import asyncio
import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.trash import RestoreCallbacks, Trash, TrashRoutes
from molecule_api.server import TRASH, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_restore_callback_rolls_back_and_only_one_concurrent_restore_runs(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [TRASH])
    trash = bonds.require("trash", as_type=Trash)
    owner = str(uuid4())
    table = "restore_probe"
    async with app.router.lifespan_context(app):
        await resource_database.migrate(
            [f"CREATE TABLE {table} (id TEXT PRIMARY KEY, value TEXT NOT NULL);"]
        )
        records = await asyncio.gather(
            *(
                trash.capture("document", "parent", snapshot, user_id=owner)
                for snapshot in (None, True, False, 42, "42", [1, 2], {"x": True})
            )
        )
        assert len({record["trashedAt"] for record in records}) == len(records)
        for expected, record in zip(
            (None, True, False, 42, "42", [1, 2], {"x": True}), records, strict=True
        ):
            loaded = await trash.get(record["id"])
            assert loaded == record
            assert (
                type(loaded["snapshot"]) is type(expected)
                and loaded["snapshot"] == expected
            )
        first = records[0]

        async def fail(snapshot, item):
            assert snapshot is None
            await trash.store.create(table, {"id": item["id"], "value": "pending"})
            raise RuntimeError("Rollback marker")

        with pytest.raises(RuntimeError, match="Rollback marker"):
            await trash.restore(first["id"], owner, fail)
        assert await trash.store.count(table) == 0
        assert (await trash.get(first["id"]))["restoredAt"] is None

        async def restore(snapshot, item):
            assert snapshot is None
            await trash.store.create(table, {"id": item["id"], "value": "restored"})

        results = await asyncio.gather(
            *(trash.restore(first["id"], owner, restore) for _ in range(4))
        )
        restored = [record for record in results if record]
        assert len(restored) == 1 and restored[0]["callbackSucceeded"] is True
        assert restored[0]["trashedItem"]["restoredBy"] == owner
        assert await trash.store.count(table) == 1
        active = await trash.get_active("document", "parent")
        assert active["id"] != first["id"]

        expired = await trash.capture(
            "document", "expired", {}, user_id=owner, ttl_ms=50
        )
        await trash.capture("document", "later", {}, user_id=owner, ttl_ms=600_000)
        cutoff = datetime.now(UTC) + timedelta(seconds=10)
        assert await trash.purge_expired(cutoff) == 1
        assert await trash.purge_expired(cutoff) == 0
        assert (await trash.get(expired["id"]))["purgedAt"] is not None
        assert await trash.purge_hard(expired["id"])
        assert not await trash.purge_hard(expired["id"])
        assert await trash.delete_parent("document", "parent") == len(records)


def test_trash_routes_isolate_owners_and_require_explicit_admin_mount(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, TRASH])
    callbacks = bonds.require("trash-restore", as_type=RestoreCallbacks)
    trash = bonds.require("trash", as_type=Trash)
    admin_routes = TrashRoutes(trash, app.state.sessions, callbacks)
    app.include_router(admin_routes.router(admin_access=True), prefix="/admin")
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    calls = []

    async def restore(snapshot, row):
        calls.append((snapshot, row["resourceId"]))

    with TestClient(app) as client:
        registered = []
        for username in ("trash-owner", "trash-viewer"):
            response = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert response.status_code == 201
            registered.append(response.json()["accessToken"])
        client.cookies.clear()
        owner, viewer = ({"Authorization": f"Bearer {token}"} for token in registered)
        owner_id = tokens.verify(registered[0])["userId"]
        item = "/api/document/weekly-report/trash"
        assert client.post(item, json={"snapshot": 1}).status_code == 401
        assert (
            client.post(
                item, headers=owner, json={"snapshot": 1, "ttlMs": 0}
            ).status_code
            == 400
        )
        assert (
            client.post(
                item, headers=owner, json={"snapshot": 1, "ttlMs": 10**20}
            ).status_code
            == 400
        )
        capture = client.post(
            item,
            headers=owner,
            json={"snapshot": "archived", "ttlMs": 600_000, "userId": str(uuid4())},
        )
        assert capture.status_code == 201
        row = capture.json()
        assert row["userId"] == owner_id and row["snapshot"] == "archived"
        assert row["expiresAt"] is not None
        link = "/api/trash/" + row["id"]
        assert client.get(link, headers=owner).json() == row
        assert client.get(link, headers=viewer).status_code == 404
        assert client.post(link + "/restore", headers=viewer).status_code == 404
        assert client.post(link + "/purge", headers=viewer).status_code == 404
        assert client.get(
            "/api/trash/count", headers=viewer, params={"userId": owner_id}
        ).json() == {"total": 0}
        assert client.get("/api/trash", headers=owner).json() == {
            "data": [row],
            "total": 1,
            "limit": 20,
            "offset": 0,
        }

        signed = tokens.sign(
            {**tokens.verify(registered[1]), "permissions": ["trash:manage"]}, 60
        )
        admin = {"Authorization": f"Bearer {signed}"}
        assert client.get(link, headers=admin).status_code == 404
        assert client.get("/admin/trash/" + row["id"], headers=admin).json() == row
        assert client.get(
            "/admin/trash/count", headers=admin, params={"userId": "invalid"}
        ).json() == {"total": 0}
        assert client.get("/admin/trash/count", headers=admin).json() == {"total": 1}

        absent = client.post(link + "/restore", headers=owner)
        assert (
            absent.status_code == 501
            and absent.json()["errorKey"] == "trash.error.noRestoreHandler"
        )
        callbacks.register("document", restore)
        recovered = client.post(link + "/restore", headers=owner)
        assert (
            recovered.status_code == 200 and recovered.json()["restoredBy"] == owner_id
        )
        assert calls == [("archived", "weekly-report")]
        assert client.post(link + "/restore", headers=owner).status_code == 409
        assert client.get("/api/trash/count", headers=owner).json() == {"total": 0}
        assert client.get(
            "/api/trash", headers=owner, params={"includeInactive": "1"}
        ).json()["data"] == [recovered.json()]
        purged = client.post(link + "/purge", headers=owner)
        assert purged.status_code == 200 and purged.json()["purgedAt"] is not None
        assert client.post(link + "/purge", headers=owner).status_code == 404
