"""Check snapshot diffs against TypeScript and persistence through both database bonds."""

import asyncio
import json
import secrets
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.access import OwnershipResolvers
from molecule_api.resources.version_history import (
    VersionRoutes,
    Versions,
    diff_snapshots,
)
from molecule_api.server import USER, VERSION_HISTORY, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def test_snapshot_diffs_match_the_typescript_public_helper():
    node = shutil.which("node")
    reference = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/version-history/src/diff.ts"
    )
    if node is None or not reference.is_file():
        pytest.skip("Node and the original TypeScript diff implementation are required")
    cases = [
        [None, None],
        [None, {"initial": None}],
        [None, [False, 0]],
        [
            {"nested": {"a": 1, "b": 2.0}, "removed": [True], "null": None},
            {"nested": {"b": 2, "a": 1.0}, "added": "field", "null": 0},
        ],
        [[False, 0], [0, False]],
        [0, False],
        ["42", 42],
        [{"title": "original"}, []],
        [False, None],
        [{"none": None}, {}],
    ]
    script = """
        const { diffSnapshots } = await import(process.argv[1]);
        const cases = JSON.parse(process.argv[2]);
        console.log(JSON.stringify(cases.map(([before, after]) => diffSnapshots(before, after))));
    """
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            reference.as_uri(),
            json.dumps(cases),
        ],
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    assert [diff_snapshots(before, after) for before, after in cases] == json.loads(
        result.stdout
    )


async def test_versions_are_atomic_append_only_and_preserve_scalar_json(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [VERSION_HISTORY])
    versions = bonds.require("version-history", as_type=Versions)
    async with app.router.lifespan_context(app):
        rows = await asyncio.gather(
            *(
                versions.create("document", "parent-key", snapshot)
                for snapshot in (None, False, 0, 42, "42", ["x"], {"x": "y"})
            )
        )
        assert {row["version"] for row in rows} == set(range(1, 8))
        for original, row in zip(
            (None, False, 0, 42, "42", ["x"], {"x": "y"}), rows, strict=True
        ):
            reloaded = await versions.get_by_id(row["id"])
            assert reloaded == row
            assert type(reloaded["snapshot"]) is type(original)
            assert reloaded["snapshot"] == original
        assert (await versions.get_latest("document", "parent-key"))["version"] == 7
        restored = await versions.restore(rows[0]["id"], None)
        assert restored["version"] == 8
        assert restored["snapshot"] is None
        assert restored["reason"] == f"Restored from version {rows[0]['version']}"
        assert await versions.count("document", "parent-key") == 8
        assert await versions.delete_parent("document", "parent-key") == 8
        assert await versions.restore(rows[0]["id"], None) is None


def test_version_routes_match_wire_contract_and_require_parent_ownership(
    resource_database,
):
    bonds = _bonds(resource_database)
    owners = OwnershipResolvers()
    bonds.bond("version-history-ownership", owners)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    app = create_app(bonds, [USER, VERSION_HISTORY])
    admin_routes = VersionRoutes(
        bonds.require("version-history", as_type=Versions),
        app.state.sessions,
        owners,
    )
    app.include_router(admin_routes.router(admin_access=True), prefix="/admin")
    with TestClient(app) as client:
        tokens_ = []
        for user in ("version-owner", "version-reader"):
            response = client.post(
                "/api/users", json={"username": user, "password": "valid-password"}
            )
            assert response.status_code == 201
            tokens_.append(response.json()["accessToken"])
        client.cookies.clear()
        owner, viewer = ({"Authorization": f"Bearer {token}"} for token in tokens_)
        owner_id = tokens.verify(tokens_[0])["userId"]
        url = "/api/document/lead-guide/versions"
        assert client.get(url).status_code == 401
        assert client.get(url, headers=owner).status_code == 404
        owners.register("document", lambda context: context.user_id == owner_id)
        assert (
            client.post(url, headers=owner, json={}).json()["errorKey"]
            == "versionHistory.error.validationFailed"
        )
        old = client.post(
            url,
            headers=owner,
            json={
                "snapshot": {"title": "First", "removed": True},
                "userId": str(uuid4()),
            },
        )
        assert old.status_code == 201
        first = old.json()
        assert first["userId"] == owner_id
        assert first["version"] == 1
        assert first["changes"] is None
        second = client.post(
            url,
            headers=owner,
            json={"snapshot": {"title": "Second", "added": None}, "reason": "Update"},
        ).json()
        delta = {
            "title": {"before": "First", "after": "Second"},
            "removed": {"before": True},
            "added": {"after": None},
        }
        assert second["changes"] == delta
        assert client.get(
            url, headers=owner, params={"limit": 1, "offset": 1}
        ).json() == {
            "data": [first],
            "total": 2,
            "limit": 1,
            "offset": 1,
        }
        assert client.get(f"{url}/count", headers=owner).json() == {"count": 2}
        assert client.get(f"{url}/2", headers=owner).json() == second
        assert (
            client.get(f"{url}/0", headers=owner).json()["errorKey"]
            == "versionHistory.error.invalidVersion"
        )
        assert client.get(f"/api/versions/{first['id']}", headers=owner).json() == first
        comparison = f"/api/versions/{second['id']}/diff/{first['id']}"
        assert client.get(comparison, headers=owner).json() == {
            "from": first,
            "to": second,
            "changes": delta,
        }
        assert (
            client.get(comparison, headers=viewer).json()["errorKey"]
            == "versionHistory.error.diffNotFound"
        )
        assert client.get(f"{url}/count", headers=viewer).status_code == 404
        assert (
            client.get(f"/api/versions/{first['id']}", headers=viewer).status_code
            == 404
        )
        signed = tokens.sign(
            {**tokens.verify(tokens_[1]), "permissions": ["versionHistory:manage"]}, 60
        )
        admin = {"Authorization": f"Bearer {signed}"}
        assert (
            client.get(f"/api/versions/{first['id']}", headers=admin).status_code == 404
        )
        assert (
            client.get(f"/admin/versions/{first['id']}", headers=admin).json() == first
        )
        assert (
            client.get(f"/admin/versions/{first['id']}", headers=viewer).status_code
            == 404
        )
        restore_url = f"/api/versions/{first['id']}/restore"
        assert client.post(restore_url, headers=viewer).status_code == 404
        restored = client.post(restore_url, headers=owner)
        assert restored.status_code == 201
        assert restored.json()["version"] == 3
        assert restored.json()["snapshot"] == first["snapshot"]
        assert restored.json()["reason"] == "Restored from version 1"
        assert client.get(f"{url}/count", headers=owner).json() == {"count": 3}
        assert client.get(f"{url}/1", headers=owner).json() == first
