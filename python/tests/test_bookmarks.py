"""Verify bookmark routes and concurrent writes against the shared database bonds."""

import asyncio
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.bookmarks import Bookmarks
from molecule_api.server import BOOKMARK, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_bookmarks_preserve_the_first_write_under_concurrency(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [BOOKMARK])
    bookmarks = bonds.require("bookmark", as_type=Bookmarks)
    viewer = str(uuid4())

    async with app.router.lifespan_context(app):
        created = await asyncio.gather(
            *(
                bookmarks.add(viewer, "article", "first", f"folder {i}")
                for i in range(5)
            )
        )
        assert len({(row["id"], row["folder"]) for row in created}) == 1
        assert await bookmarks.get_folders(viewer) == [created[0]["folder"]]


def test_bookmark_http_contract_scopes_every_route_to_its_owner(resource_database):
    with TestClient(create_app(_bonds(resource_database), [USER, BOOKMARK])) as client:
        headers = []
        for username in ("bookmark-reader", "bookmark-other"):
            account = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert account.status_code == 201
            headers.append({"Authorization": account.headers["authorization"]})
        viewer, other = headers
        client.cookies.clear()

        url = "/api/bookmarks"
        article = {"resourceType": "article", "resourceId": "first"}
        check_url = f"{url}/check/article/first"
        assert client.get(url).status_code == 401
        assert client.post(url, json=article).status_code == 401
        assert client.get(check_url).status_code == 401
        assert client.get(f"{url}/folders").status_code == 401
        assert client.delete(f"{url}/article/first").status_code == 401
        for invalid in (
            {"resourceType": "", "resourceId": "first"},
            {**article, "folder": None},
            {**article, "folder": "x" * 256},
            {**article, "folder": "🔒" * 128},
        ):
            assert client.post(url, headers=viewer, json=invalid).status_code == 400

        invalid_fields = client.post(
            url, headers=viewer, json={"resourceType": "", "folder": None}
        )
        assert invalid_fields.json() == {
            "error": "resourceType: Too small: expected string to have >=1 characters, "
            "resourceId: Invalid input: expected string, received undefined, "
            "folder: Invalid input: expected string, received null",
            "errorKey": "bookmark.error.validationFailed",
        }

        bookmark = client.post(
            url, headers=viewer, json={**article, "folder": "Research"}
        )
        repeated = client.post(url, headers=viewer, json={**article, "folder": "Later"})
        assert bookmark.status_code == repeated.status_code == 201
        saved = bookmark.json()
        assert repeated.json() == saved
        assert saved["folder"] == "Research"
        for data in (
            {"resourceType": "article", "resourceId": "second", "folder": "Research"},
            {"resourceType": "project", "resourceId": "first", "folder": "Ideas"},
            {"resourceType": "article", "resourceId": "third"},
        ):
            assert client.post(url, headers=viewer, json=data).status_code == 201
        assert (
            client.post(
                url, headers=other, json={**article, "folder": "Private"}
            ).status_code
            == 201
        )

        page = client.get(
            url,
            headers=viewer,
            params={
                "resourceType": "article",
                "folder": "Research",
                "limit": 1,
                "offset": 1,
            },
        )
        assert page.json() == {"data": [saved], "total": 2, "limit": 1, "offset": 1}
        assert client.get(f"{url}/folders", headers=viewer).json() == {
            "folders": ["Ideas", "Research"]
        }
        assert client.get(f"{url}/folders", headers=other).json() == {
            "folders": ["Private"]
        }
        assert client.get(url, headers=other).json()["total"] == 1
        assert client.get(check_url, headers=viewer).json() == {"bookmarked": True}
        assert client.delete(f"{url}/article/first", headers=viewer).status_code == 204
        assert client.delete(f"{url}/article/first", headers=viewer).status_code == 204
        assert client.get(check_url, headers=viewer).json() == {"bookmarked": False}
        assert client.get(check_url, headers=other).json() == {"bookmarked": True}
