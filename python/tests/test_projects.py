"""Verify project CRUD, scope checks, and concurrent partial JSON updates."""

import asyncio
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.projects import ProjectCreate, Projects, ProjectUpdate
from molecule_api.server import PROJECT, USER, create_app


def test_project_crud_and_concurrent_configuration_updates(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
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
        }
        created = client.post(url, headers=owner, json=payload)
        assert created.status_code == 201
        initial = created.json()
        assert initial["slug"] == "example-demo"
        assert all(initial[name] == value for name, value in payload.items())
        assert initial["settings"] == initial["envVars"] == {}
        assert initial["sandboxStatus"] == "stopped"
        project_id = initial["id"]
        detail = f"{url}/{project_id}"
        assert client.get(detail, headers=owner).json() == initial
        assert client.get(url, headers=other).json() == []
        for path in (detail, f"{url}/{uuid4()}"):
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
