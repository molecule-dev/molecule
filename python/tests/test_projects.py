"""Verify project CRUD, scope checks, and concurrent partial JSON updates."""

import asyncio
import secrets
from importlib.resources import files
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.database import DataStore
from molecule_api.default_bonds import NoopAnalytics
from molecule_api.resources.projects import ProjectCreate, Projects, ProjectUpdate
from molecule_api.server import PROJECT, USER, create_app


def test_project_crud_and_concurrent_configuration_updates(
    resource_database, monkeypatch
):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    events = []

    class CaptureAnalytics(NoopAnalytics):
        async def track(self, event):
            events.append(event)

    bonds.bond("analytics", CaptureAnalytics())
    app = create_app(bonds, [USER, PROJECT])
    with TestClient(app) as client:
        accounts = []
        for username in ("project-owner", "project-other"):
            result = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert result.status_code == 201
            accounts.append(result)
        owner_id = accounts[0].json()["user"]["id"]
        owner, other = (
            {"Authorization": account.headers["authorization"]} for account in accounts
        )
        client.cookies.clear()
        url = "/api/projects"
        assert client.get(url).json()["errorKey"] == "user.error.unauthorized"
        assert (
            client.post(url, headers=owner, json={}).json()["errorKey"]
            == "project.error.nameAndTypeRequired"
        )
        assert (
            client.post(
                url, headers=owner, json={"name": "Demo", "projectType": "unsupported"}
            ).json()["errorKey"]
            == "project.error.invalidType"
        )

        payload = {
            "name": "Example Demo",
            "projectType": "full-stack",
            "framework": "react",
            "packages": ["@molecule/api-resource-user"],
            "productionRegion": "sjc",
        }
        created = client.post(url, headers=owner, json={**payload, "template": "blank"})
        assert created.status_code == 201
        initial = created.json()
        assert initial["slug"] == "example-demo"
        assert all(initial[name] == value for name, value in payload.items())
        assert initial["settings"] == initial["envVars"] == {}
        assert initial["sandboxStatus"] == "stopped"
        assert events == [
            {
                "name": "project.created",
                "userId": owner_id,
                "properties": {
                    "projectType": "full-stack",
                    "framework": "react",
                    "template": "blank",
                    "packages": "@molecule/api-resource-user",
                },
            }
        ]
        project_id = initial["id"]
        detail = f"{url}/{project_id}"
        assert client.get(detail, headers=owner).json() == initial
        assert client.get(url, headers=other).json() == []
        assert client.get(f"{url}/malformed").status_code == 401
        for path in (detail, f"{url}/{uuid4()}", f"{url}/malformed"):
            assert client.get(path, headers=other).json() == {
                "error": "Access denied",
                "errorKey": "project.error.forbidden",
            }
        assert (
            client.patch(detail, headers=other, json={"name": "Unknown"}).status_code
            == 403
        )
        assert client.delete(detail, headers=other).status_code == 403

        assert (
            client.patch(
                detail,
                headers=owner,
                json={
                    "settings": {"theme": "light"},
                    "envVars": {"REGION": "eu"},
                    "packages": [],
                    "brandingSpec": {"source": "user"},
                    "templateSlug": "blank",
                    "sandboxId": "placeholder",
                    "sandboxStatus": "running",
                },
            ).status_code
            == 200
        )

        async def edit_concurrently():
            projects = bonds.require("project", as_type=Projects)
            await asyncio.gather(
                projects.update(
                    owner_id, project_id, ProjectUpdate(settings={"model": "default"})
                ),
                projects.update(
                    owner_id,
                    project_id,
                    ProjectUpdate(
                        settings={"mode": "review"}, envVars={"LOCALE": "en"}
                    ),
                ),
            )
            return await asyncio.gather(
                *(projects.create(owner_id, ProjectCreate(**payload)) for _ in range(3))
            )

        assert client.portal is not None
        siblings = client.portal.call(edit_concurrently)
        assert {row["slug"] for row in siblings} == {
            "example-demo-2",
            "example-demo-3",
            "example-demo-4",
        }
        stored = client.get(detail, headers=owner).json()
        assert stored["settings"] == {
            "theme": "light",
            "model": "default",
            "mode": "review",
        }
        assert stored["envVars"] == {"REGION": "eu", "LOCALE": "en"}
        assert stored["templateSlug"] == "blank" and stored["brandingSpec"] == {
            "source": "user"
        }
        assert stored["packages"] == [] and stored["sandboxStatus"] == "running"
        revised = client.patch(
            detail,
            headers=owner,
            json={"framework": None, "sandboxId": None, "brandingSpec": None},
        ).json()
        assert (
            revised["framework"]
            is revised["sandboxId"]
            is revised["brandingSpec"]
            is None
        )
        assert len(client.get(url, headers=owner).json()) == 4
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(detail, headers=owner).status_code == 403
        assert events[-1] == {
            "name": "project.deleted",
            "userId": owner_id,
            "properties": {"projectId": project_id},
        }

        async def unavailable(*_args, **_kwargs):
            raise RuntimeError("Private fixture diagnostic.")

        with monkeypatch.context() as patch:
            patch.setattr(Projects, "get", unavailable)
            denied = client.get(f"{url}/{siblings[0]['id']}", headers=owner)
            assert denied.status_code == 403
            assert denied.json()["errorKey"] == "project.error.forbidden"
        with monkeypatch.context() as patch:
            patch.setattr(Projects, "list_projects", unavailable)
            failed = client.get(url, headers=owner)
            assert failed.status_code == 500
            assert failed.json() == {
                "error": "Failed to list projects",
                "errorKey": "project.error.listFailed",
            }


async def test_project_region_migration_preserves_existing_rows(tmp_path):
    database = SQLitePool(str(tmp_path / "legacy-projects.sqlite3"))
    await database.open()
    schemas = files("molecule_api").joinpath("schemas")
    try:
        await database.migrate(
            [
                schemas.joinpath(name).read_text(encoding="utf-8")
                for name in ("users.sql", "projects.sql")
            ]
        )
        store = DataStore(database)
        owner = await store.create(
            "users", {"id": str(uuid4()), "username": "legacy-owner"}
        )
        project = await store.create(
            "projects",
            {
                "userId": owner["id"],
                "name": "Original project",
                "slug": "original-project",
            },
        )
    finally:
        await database.close()

    bonds = BondRegistry()
    bonds.bond("database", database)
    key = secrets.token_hex(32)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    app = create_app(bonds, [PROJECT])
    async with app.router.lifespan_context(app):
        projects = bonds.require("project", as_type=Projects)
        preserved = await projects.get(owner["id"], project["id"])
        assert preserved["name"] == "Original project"
        assert "productionRegion" not in preserved
        new = await projects.create(
            owner["id"],
            ProjectCreate(name="Regional", projectType="api", productionRegion="sjc"),
        )
        assert new["productionRegion"] == "sjc"
    async with app.router.lifespan_context(app):
        assert (await projects.get(owner["id"], new["id"]))["productionRegion"] == "sjc"
