"""Exercise resource templates through real session and database bonds."""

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


def test_template_substitution_matches_original_typescript():
    node = shutil.which("node")
    service = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/template/src/service.ts"
    )
    if node is None or not service.is_file():
        pytest.skip("Node and the original TypeScript template service are required")
    request = {
        "snapshot": {
            "description": "BOM: {{\ufeffexample}}, not JS whitespace: {{\u0085example}}",
            "nested": [
                "{{small}}",
                "{{large}}",
                "{{negativeZero}}",
                "{{unused}}",
                1,
                None,
            ],
        },
        "variables": [
            {"name": "example", "defaultValue": True},
            {"name": "unused", "required": True},
            {"name": "nullValue", "defaultValue": None, "required": True},
        ],
    }
    supplied = {"small": 1e-7, "large": 1e21, "negativeZero": -0.0}
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            import { registerHooks } from 'node:module';
            registerHooks({
              resolve(specifier, context, next) {
                if (specifier !== '@molecule/api-database') return next(specifier, context);
                return {
                  shortCircuit: true,
                  url: 'data:text/javascript,export const create = undefined, deleteMany = undefined, findMany = undefined, findOne = undefined, updateById = undefined',
                };
              }
            });
            const { instantiateTemplate } = await import(process.argv[1]);
            const [template, supplied] = JSON.parse(readFileSync(0, 'utf8'));
            console.log(JSON.stringify(instantiateTemplate(template, supplied)));
            """,
            service.as_uri(),
        ],
        input=json.dumps([request, supplied]),
        env={},
        capture_output=True,
        text=True,
        check=False,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr
    assert instantiate_template(
        request["snapshot"], request["variables"], supplied
    ) == json.loads(result.stdout)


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
        assert await templates.instantiate_by_id(identifier) == {
            "payload": record["snapshot"],
            "resolvedVariables": {},
            "missingVariables": [],
        }
        assert await templates.instantiate_by_id(str(uuid4())) is None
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


def test_template_routes_scope_visibility_mutation_and_instantiation(
    resource_database, monkeypatch
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, TEMPLATE])
    with TestClient(app) as client:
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
            {**source, "name": "🙂" * 128},
            {**source, "description": "🙂" * 1025},
            {**source, "tags": ["🙂" * 33]},
            {**source, "variables": [{"name": "name", "description": "🙂" * 257}]},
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
        for optional_body in (b"", b"null", b"{}"):
            default_instance = client.post(
                f"{detail}/instantiate", headers=viewer, content=optional_body
            )
            assert default_instance.status_code == 200
            assert set(default_instance.json()["missingVariables"]) == {
                "name",
                "subscribed",
            }
        invalid_instance = client.post(
            f"{detail}/instantiate", headers=viewer, content=b"[]"
        )
        assert invalid_instance.status_code == 400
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
        templates = bonds.require("template", as_type=Templates)

        async def unavailable(*args, **kwargs):
            raise RuntimeError("fixture database detail")

        with monkeypatch.context() as fixtures:
            fixtures.setattr(templates, "get", unavailable)
            fixtures.setattr(templates, "create", unavailable)
            fixtures.setattr(templates, "list_templates", unavailable)
            for method, path, data, operation in (
                ("POST", url, source, "create"),
                ("GET", url, None, "list"),
                ("GET", detail, None, "read"),
                ("PATCH", detail, {}, "update"),
                ("DELETE", detail, None, "delete"),
                ("POST", f"{detail}/instantiate", {}, "instantiate"),
            ):
                failed = client.request(method, path, headers=owner, json=data)
                assert failed.status_code == 500
                assert failed.json()["errorKey"] == f"template.error.{operation}Failed"
                assert "fixture database detail" not in failed.text
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(detail, headers=viewer).status_code == 404
