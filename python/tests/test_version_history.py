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
    VERSION_HISTORY_ADMIN_PERMISSION,
    VERSION_HISTORY_PERMISSION_ACTION,
    VERSION_HISTORY_PERMISSION_RESOURCE,
    VersionOwnership,
    VersionOwnershipResolvers,
    VersionRoutes,
    Versions,
    diff_snapshots,
    is_version_history_admin,
)
from molecule_api.server import USER, VERSION_HISTORY, create_app
from molecule_api.session import Session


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
        env={},
    )
    assert [diff_snapshots(before, after) for before, after in cases] == json.loads(
        result.stdout
    )


async def test_ownership_and_administrator_claims_match_typescript():
    node = shutil.which("node")
    directory = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/version-history/src"
    )
    if not node or not directory.is_dir():
        pytest.skip("Node and the original version history policy are required")
    claims = [
        None,
        {"isAdmin": True},
        {"userId": "viewer"},
        {"userId": "viewer", "isAdmin": True},
        {"userId": "viewer", "isAdmin": "true"},
        {"userId": "viewer", "role": "admin"},
        {"userId": "viewer", "roles": ["admin"]},
        {"userId": "viewer", "roles": "admin"},
        {"userId": "viewer", "permissions": ["admin"]},
        {"userId": "viewer", "permissions": ["versionHistory:manage"]},
        {"userId": "viewer", "permissions": ["tag:manage"]},
    ]
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { registerHooks } from 'node:module';
        const base = process.argv[1];
        registerHooks({
          resolve(specifier, context, next) {
            if (specifier === '../registry.js' && context.parentURL?.startsWith(base)) {
              return next('../registry.ts', context);
            }
            return next(specifier, context);
          },
        });
        const registry = await import(base + '/registry.ts');
        const auth = await import(base + '/authorizers/ownership.ts');
        const context = { resourceType: 'document', resourceId: 'fixture', userId: 'owner' };
        const response = { locals: {} };
        const decisions = [await auth.isVersionAuthorized(response, context)];
        const resolver = async ({ userId }) => userId === 'owner';
        registry.registerOwnershipResolver('document', resolver);
        decisions.push(registry.getOwnershipResolver('document') === resolver);
        decisions.push(await auth.isVersionAuthorized(response, context));
        decisions.push(await auth.isVersionAuthorized(response, { ...context, userId: 'other' }));
        decisions.push(registry.unregisterOwnershipResolver('document'));
        decisions.push(registry.unregisterOwnershipResolver('document'));
        registry.registerOwnershipResolver('document', resolver);
        registry.clearOwnershipResolvers();
        decisions.push(await auth.isVersionAuthorized(response, context));
        const admin = JSON.parse(process.argv[2]).map(session => auth.isVersionHistoryAdmin({ locals: { session } }));
        console.log(JSON.stringify({ decisions, admin, constants: [
          auth.VERSION_HISTORY_ADMIN_PERMISSION, auth.VERSION_HISTORY_PERMISSION_ACTION,
          auth.VERSION_HISTORY_PERMISSION_RESOURCE,
        ] }));
        """,
        directory.as_uri(),
        json.dumps(claims),
        env={},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(process.communicate(), 10)
    assert process.returncode == 0, diagnostic.decode()

    owners = VersionOwnershipResolvers()
    parent = VersionOwnership("document", "fixture", "owner")
    decisions = [await owners.allows(parent)]

    async def resolver(context):
        return context.user_id == "owner"

    owners.register("document", resolver)
    decisions.extend(
        (
            owners.get("document") is resolver,
            await owners.allows(parent),
            await owners.allows(VersionOwnership("document", "fixture", "other")),
            owners.unregister("document"),
            owners.unregister("document"),
        )
    )
    owners.register("document", resolver)
    owners.clear()
    decisions.append(await owners.allows(parent))
    sessions = [
        Session(claim.get("userId", ""), "device", None, claim) if claim else None
        for claim in claims
    ]
    assert {
        "decisions": decisions,
        "admin": [is_version_history_admin(session) for session in sessions],
        "constants": [
            VERSION_HISTORY_ADMIN_PERMISSION,
            VERSION_HISTORY_PERMISSION_ACTION,
            VERSION_HISTORY_PERMISSION_RESOURCE,
        ],
    } == json.loads(output)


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
    monkeypatch,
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
    with TestClient(app, raise_server_exceptions=False) as client:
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
        assert client.post(url, headers=owner, json={"reason": False}).json() == {
            "error": "snapshot: Invalid input, reason: Invalid input: expected string, received boolean",
            "errorKey": "versionHistory.error.validationFailed",
        }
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
        assert client.get(
            url, headers=owner, params={"limit": "\ufeff1item", "offset": "-2items"}
        ).json() == {"data": [second], "total": 2, "limit": 1, "offset": -2}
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
        for path, payload in (
            (url, {"snapshot": {}, "reason": "😀" * 2001}),
            (restore_url, {"reason": "😀" * 2001}),
        ):
            invalid = client.post(path, headers=owner, json=payload)
            assert invalid.status_code == 400
            assert invalid.json() == {
                "error": "reason: Too big: expected string to have <=2000 characters",
                "errorKey": "versionHistory.error.validationFailed",
            }
        restored = client.post(restore_url, headers=owner)
        assert restored.status_code == 201
        assert restored.json()["version"] == 3
        assert restored.json()["snapshot"] == first["snapshot"]
        assert restored.json()["reason"] == "Restored from version 1"
        assert client.get(f"{url}/count", headers=owner).json() == {"count": 3}
        assert client.get(f"{url}/1", headers=owner).json() == first
        explicit = "😀" * 2000
        restored = client.post(restore_url, headers=owner, json={"reason": explicit})
        assert restored.status_code == 201
        assert restored.json()["reason"] == explicit

        async def unavailable(*_args, **_kwargs):
            raise OSError("Private fixture diagnostic.")

        for operation, method, path, payload, action, message in (
            ("create", "POST", url, {"snapshot": 0}, "create", "create version"),
            ("page", "GET", url, None, "list", "list versions"),
            ("count", "GET", f"{url}/count", None, "count", "count versions"),
            ("get", "GET", f"{url}/1", None, "read", "read version"),
            (
                "get_by_id",
                "GET",
                f"/api/versions/{first['id']}",
                None,
                "read",
                "read version",
            ),
            ("restore", "POST", restore_url, {}, "restore", "restore version"),
            ("get_by_id", "GET", comparison, None, "diff", "diff versions"),
        ):
            with monkeypatch.context() as patch:
                patch.setattr(Versions, operation, unavailable)
                response = client.request(method, path, headers=owner, json=payload)
            assert response.status_code == 500
            assert response.json() == {
                "error": f"Failed to {message}",
                "errorKey": f"versionHistory.error.{action}Failed",
            }
