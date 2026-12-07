"""Verify feature flag targeting, persistence, and the isolated resource routes."""

import asyncio
import secrets
from importlib.resources import files
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.database_feature_flags import DatabaseFeatureFlags
from molecule_api.feature_flags import FeatureFlags
from molecule_api.server import FEATURE_FLAG, USER, create_app


async def test_feature_flag_provider_contract(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    flags = FeatureFlags(bonds)
    assert not flags.has_provider()
    with pytest.raises(LookupError):
        flags.get_provider()
    flags.set_provider(DatabaseFeatureFlags.for_application(resource_database))
    assert flags.has_provider()
    app = create_app(bonds)

    async with app.router.lifespan_context(app):
        assert await flags.get_flag("missing") is None
        assert not await flags.is_enabled("missing")
        with pytest.raises(LookupError, match="Feature flag not found"):
            await flags.delete_flag("missing")

        updates = await asyncio.gather(
            *(flags.set_flag({"name": "dashboard", "enabled": False}) for _ in range(5))
        )
        assert len({flag["createdAt"] for flag in updates}) == 1
        assert not await flags.is_enabled("dashboard")
        flag = await flags.set_flag(
            {"name": "dashboard", "enabled": True, "percentage": 82}
        )
        assert flag["createdAt"] == updates[0]["createdAt"]
        assert flag["updatedAt"] >= flag["createdAt"]
        assert await flags.is_enabled("dashboard")
        assert await flags.is_enabled("dashboard", {"userId": "usuário😀"})
        assert not await flags.is_enabled("dashboard", {"userId": "subscriber-1"})
        assert await flags.is_enabled("dashboard", {"userId": "subscriber-2"})

        await flags.set_flag(
            {
                "name": "alternate",
                "enabled": True,
                "description": "Use the alternate flow",
                "rules": [
                    {"attribute": "beta", "operator": "eq", "value": True},
                    {"attribute": "region", "operator": "neq", "value": None},
                    {"attribute": "region", "operator": "in", "value": ["EU", "APAC"]},
                    {"attribute": "plan", "operator": "notIn", "value": ["free"]},
                    {"attribute": "age", "operator": "gt", "value": 21},
                    {"attribute": "age", "operator": "lt", "value": 65},
                ],
            }
        )
        attributes = {"beta": True, "region": "EU", "plan": "plus", "age": 30}
        assert await flags.is_enabled("alternate", {"attributes": attributes})
        for field, rejected in (
            ("beta", 1),
            ("region", None),
            ("region", "US"),
            ("plan", "free"),
            ("age", 21),
            ("age", 65),
            ("age", "30"),
        ):
            assert not await flags.is_enabled(
                "alternate", {"attributes": {**attributes, field: rejected}}
            )
        assert await flags.is_enabled("alternate")
        assert not await flags.is_enabled("alternate", {})
        assert await flags.evaluate_for_user("tenant-a", ["alternate", "missing"]) == {
            "alternate": False
        }
        assert await flags.evaluate_for_user("tenant-a", []) == {
            "alternate": False,
            "dashboard": True,
        }
        assert [row["name"] for row in await flags.get_all_flags()] == [
            "alternate",
            "dashboard",
        ]
        await flags.delete_flag("alternate")
        assert await flags.get_flag("alternate") is None

        schema = files("molecule_api").joinpath("schemas/molecule_feature_flags.sql")
        for table_name in ("feature_flags", "custom_flags"):
            table = schema.read_text(encoding="utf-8").replace(
                "molecule_feature_flags", table_name
            )
            await resource_database.migrate(
                [table.replace(" DEFAULT gen_random_uuid()", "")]
            )
        default = DatabaseFeatureFlags(resource_database)
        custom = DatabaseFeatureFlags(resource_database, "custom_flags")
        await default.set_flag({"name": "default", "enabled": True})
        await custom.set_flag({"name": "alternate", "enabled": True})
        assert await default.is_enabled("default")
        assert await custom.is_enabled("alternate")
        assert not await default.is_enabled("alternate")
        assert not await flags.is_enabled("default")


def test_feature_flag_http_contract_with_database_bond_also_installed(
    resource_database,
):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    FeatureFlags(bonds).set_provider(
        DatabaseFeatureFlags.for_application(resource_database)
    )
    app = create_app(bonds, [USER, FEATURE_FLAG])
    with TestClient(app) as client:
        headers = []
        for username in ("flag-owner", "flag-other"):
            result = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert result.status_code == 201
            headers.append({"Authorization": result.headers["authorization"]})
        owner, other = headers
        client.cookies.clear()

        base = "/api/flags"
        assert client.get(base).status_code == 401
        assert client.get(base, headers=owner, params={"limit": 201}).status_code == 400
        repeated = client.get(
            base, headers=owner, params=[("page", "1"), ("page", "2")]
        )
        assert repeated.status_code == 400
        assert repeated.json()["errors"][0]["field"] == "page"
        unicode_limit = client.post(
            base, headers=owner, json={"name": "🔒" * 128, "key": "overlength"}
        )
        assert unicode_limit.status_code == 400
        assert unicode_limit.json()["errors"][0]["field"] == "name"
        assert (
            client.post(
                base, headers=owner, json={"name": "Bad", "key": "bad key"}
            ).status_code
            == 400
        )
        assert (
            client.post(
                base,
                headers=owner,
                json={"name": "Bad", "key": "bad", "rollout_percentage": "42"},
            ).status_code
            == 400
        )
        project = str(uuid4())
        payload = {
            "project_id": project.upper(),
            "key": "new-menu",
            "name": "New menu",
            "flag_type": "multivariate",
            "default_value": {"mode": "control"},
            "is_enabled": True,
            "rollout_percentage": 50,
            "environment": "staging",
        }
        created = client.post(base, headers=owner, json=payload)
        assert created.status_code == 201
        row = created.json()
        payload["project_id"] = project
        assert all(
            type(row[field]) is type(value) and row[field] == value
            for field, value in payload.items()
        )
        assert row["state"] == "off" and row["stale_days"] == 30
        url = f"{base}/{row['id']}"
        assert client.get(url, headers=owner).json() == row
        assert client.get(url, headers=other).json() == {"error": "Flag not found"}

        class Translations:
            def translate(self, key, *args, **kwargs):
                return {
                    "flag.notFound": "Flag introuvable",
                    "rule.notFound": "Règle introuvable",
                }.get(key, kwargs.get("default", key))

            def exists(self, key):
                return key in {"flag.notFound", "rule.notFound"}

        bonds.bond("i18n", Translations())
        assert client.get(url, headers=other).json() == {"error": "Flag introuvable"}
        bonds.unbond("i18n")
        assert client.put(url, headers=other, json={"state": "on"}).status_code == 404
        assert client.delete(url, headers=other).status_code == 404
        assert client.get(base, headers=other).json()["total"] == 0
        assert (
            client.post(
                base, headers=owner, json={"key": "another", "name": "Another"}
            ).status_code
            == 201
        )

        update = client.put(
            url, headers=owner, json={"state": "on", "default_value": "new"}
        )
        assert update.status_code == 200
        assert update.json()["default_value"] == "new"
        assert update.json()["updated_at"] >= row["updated_at"]
        page = client.get(
            base,
            headers=owner,
            params={
                "project_id": project.upper(),
                "environment": "staging",
                "state": "on",
                "limit": "0x1",
            },
        ).json()
        assert page == {"data": [update.json()], "total": 1, "page": 1, "limit": 1}
        rule_url = f"{url}/rules"
        assert client.get(rule_url, headers=other).status_code == 404
        assert (
            client.post(
                rule_url, headers=other, json={"attribute": "region", "operator": "in"}
            ).status_code
            == 404
        )
        for priority, served in ((50, False), (10, "new")):
            added = client.post(
                rule_url,
                headers=owner,
                json={
                    "attribute": "region",
                    "operator": "in",
                    "value": ["EU"],
                    "serve_value": served,
                    "priority": priority,
                },
            )
            assert added.status_code == 201
            assert added.json()["value"] == ["EU"]
            actual = added.json()["serve_value"]
            assert type(actual) is type(served) and actual == served
        rules = client.get(rule_url, headers=owner).json()
        assert [rule["priority"] for rule in rules] == [10, 50]
        deletion = f"{rule_url}/{rules[0]['id']}"
        assert client.delete(deletion, headers=other).status_code == 404
        assert client.delete(deletion, headers=owner).status_code == 204
        assert client.delete(deletion, headers=owner).json() == {
            "error": "Rule not found"
        }
        assert client.delete(url, headers=owner).status_code == 204
        assert client.get(rule_url, headers=owner).status_code == 404
        assert client.portal is not None
        assert (
            client.portal.call(app.state.store.count, "feature_flag_targeting_rules")
            == 0
        )
