"""Exercise resource templates through real session and database bonds."""

import asyncio
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.templates import Templates, instantiate_template
from molecule_api.server import TEMPLATE, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def test_snapshot_instantiation_matches_the_typescript_variable_contract():
    snapshot = {
        "{{key}}": [
            "{{ name }}",
            "{{unknown}}-{{unknown}}",
            "{{nullValue}}",
            "{{count}}",
            False,
        ]
    }
    declarations = [
        {"name": "name", "defaultValue": "Default"},
        {"name": "nullValue", "defaultValue": None, "required": True},
        {"name": "unused", "required": True},
    ]
    assert instantiate_template(
        snapshot, declarations, {"name": False, "count": 7.0}
    ) == {
        "payload": {"{{key}}": ["false", "{{unknown}}-{{unknown}}", "", "7", False]},
        "resolvedVariables": {"name": False, "nullValue": None, "count": 7.0},
        "missingVariables": ["unknown", "nullValue", "unused"],
    }
    assert snapshot["{{key}}"][0] == "{{ name }}"


async def test_template_json_values_and_atomic_versions(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [TEMPLATE])
    templates = bonds.require("template", as_type=Templates)
    owner, other = str(uuid4()), str(uuid4())
    async with app.router.lifespan_context(app):
        for index, snapshot in enumerate(
            (None, True, False, 0, 42, "42", ["one"], {"key": "value"})
        ):
            record = await templates.create(
                owner=owner,
                fields={
                    "resourceType": "note",
                    "name": "Example",
                    "slug": f"example-{index}",
                    "snapshot": snapshot,
                },
            )
            restored = await templates.get_by_slug("note", f"example-{index}")
            assert restored == record
            assert type(record["snapshot"]) is type(snapshot)
            assert record["snapshot"] == snapshot
        identifier = record["id"]
        assert await templates.update(identifier, other, {}) is None
        assert await templates.update(identifier, other, {"name": "Foreign"}) is None
        assert not await templates.delete(identifier, other)
        versions = await asyncio.gather(
            *(
                templates.update(identifier, owner, {"description": f"Edit {i}"})
                for i in range(5)
            )
        )
        assert sorted(row["version"] for row in versions) == [2, 3, 4, 5, 6]
        assert (await templates.get(identifier))["version"] == 6


def test_template_routes_scope_visibility_mutation_and_instantiation(resource_database):
    with TestClient(create_app(_bonds(resource_database), [USER, TEMPLATE])) as client:
        sessions = []
        for username in ("template-owner", "template-viewer"):
            account = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert account.status_code == 201
            sessions.append({"Authorization": account.headers["authorization"]})
        owner, viewer = sessions
        client.cookies.clear()

        url = "/api/resource-templates"
        source = {
            "resourceType": "document",
            "slug": "welcome",
            "name": "Welcome",
            "snapshot": {
                "subject": "Hi {{ name }}",
                "labels": ["{{source}}", "{{subscribed}}"],
            },
            "variables": [
                {"name": "name", "required": True},
                {"name": "source", "defaultValue": "email"},
            ],
            "tags": ["customer", "letter"],
            "createdBy": str(uuid4()),
        }
        assert client.get(url).status_code == 401
        assert client.post(url, json=source).status_code == 401
        for invalid in (
            {**source, "slug": " spaces !"},
            {**source, "isPublic": "true"},
            {**source, "tags": [""]},
        ):
            assert client.post(url, headers=owner, json=invalid).status_code == 400

        created = client.post(url, headers=owner, json=source)
        assert created.status_code == 201
        private = created.json()
        assert private["createdBy"] != source["createdBy"]
        assert private["version"] == 1
        assert private["isPublic"] is False
        assert client.post(url, headers=viewer, json=source).status_code == 409

        detail = f"{url}/{private['id']}"
        assert client.get(detail, headers=viewer).status_code == 404
        assert (
            client.post(f"{detail}/instantiate", headers=viewer, json={}).status_code
            == 404
        )
        assert (
            client.patch(detail, headers=viewer, json={"isPublic": True}).status_code
            == 403
        )
        assert client.delete(detail, headers=viewer).status_code == 403
        assert (
            client.get(
                url, headers=viewer, params={"createdBy": private["createdBy"]}
            ).json()["total"]
            == 0
        )
        assert (
            client.get(url, headers=owner, params={"publicOnly": "1"}).json()["total"]
            == 0
        )
        assert client.patch(detail, headers=owner, json={}).json() == private

        public = client.patch(
            detail, headers=owner, json={"isPublic": True, "description": "A letter"}
        ).json()
        assert public["version"] == 2
        assert client.get(detail, headers=viewer).json() == public
        assert client.get(
            url, headers=viewer, params={"tags": "other, letter", "limit": 1}
        ).json() == {
            "data": [public],
            "total": 1,
            "limit": 1,
            "offset": 0,
        }
        assert client.get(
            url,
            headers=viewer,
            params=[("tags", "other"), ("tags", "letter"), ("offset", "1")],
        ).json() == {
            "data": [],
            "total": 1,
            "limit": 50,
            "offset": 1,
        }
        assert (
            client.get(url, headers=viewer, params={"resourceType": "invoice"}).json()[
                "total"
            ]
            == 0
        )
        instance = client.post(
            f"{detail}/instantiate",
            headers=viewer,
            json={"variables": {"name": "Ada", "subscribed": False}},
        )
        assert instance.json() == {
            "payload": {"subject": "Hi Ada", "labels": ["email", "false"]},
            "resolvedVariables": {
                "name": "Ada",
                "source": "email",
                "subscribed": False,
            },
            "missingVariables": [],
        }
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(detail, headers=viewer).status_code == 404
