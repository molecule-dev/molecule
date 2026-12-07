"""Wiki route authorization, legacy-safe hierarchy, and index updates."""

import asyncio
import secrets
from importlib.resources import files
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite_search import SQLiteSearch
from molecule_api.database import DataStore
from molecule_api.http import ApiError
from molecule_api.resources.wiki_pages import PageCreate, PagePatch, WikiPages
from molecule_api.search import Search
from molecule_api.server import USER, WIKI_PAGE, create_app


def _bonds(database):
    bonds = BondRegistry()
    key = secrets.token_hex(32)
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def test_wiki_pages_routes_and_visibility(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, WIKI_PAGE])
    wiki = bonds.require("wiki-page", as_type=WikiPages)
    with TestClient(app) as client:

        def account(name):
            created = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert created.status_code == 201
            return created.json()["props"]["id"], {
                "Authorization": created.headers["authorization"]
            }

        owner, authorized = account("wiki-owner")
        _, visitor = account("wiki-visitor")
        client.cookies.clear()

        async def seed_spaces():
            return [
                await wiki.store.create(
                    "wiki_spaces",
                    {
                        "id": str(uuid4()),
                        "owner_id": owner,
                        "name": title,
                        "slug": title.lower(),
                        "is_public": public,
                    },
                )
                for (title, public) in (("Private", False), ("Public", True))
            ]

        privately, publicly = client.portal.call(seed_spaces)
        base = "/api/pages"
        assert client.get(base).status_code == 401
        assert client.get(base, headers=authorized).status_code == 400
        assert (
            client.get(
                base, headers=visitor, params={"space_id": privately["id"]}
            ).status_code
            == 404
        )
        assert (
            client.get(
                base, headers=visitor, params={"space_id": publicly["id"]}
            ).json()
            == []
        )
        made = client.post(
            base,
            headers=authorized,
            json={
                "space_id": privately["id"],
                "title": "Démo Wiki",
                "body": "Private text",
            },
        )
        assert made.status_code == 201
        root = made.json()
        assert root["slug"] == "demo-wiki" and root["is_published"] is False
        assert client.get(base + "/" + root["id"], headers=visitor).status_code == 404
        assert (
            client.post(
                base,
                headers=visitor,
                json={
                    "space_id": publicly["id"],
                    "title": "No writes",
                },
            ).status_code
            == 404
        )
        assert (
            client.post(
                base,
                headers=authorized,
                json={
                    "space_id": publicly["id"],
                    "parent_id": root["id"],
                    "title": "Cross-space",
                },
            ).status_code
            == 400
        )
        child = client.post(
            base,
            headers=authorized,
            json={
                "space_id": privately["id"],
                "title": "Child",
                "position": -2,
                "parent_id": root["id"],
                "is_published": True,
            },
        ).json()
        view = base + "/" + child["id"]
        assert client.get(view, headers=authorized).json()["parent_id"] == root["id"]
        slug_url = f"{base}/by-slug/{privately['id']}/child"
        assert client.get(slug_url, headers=authorized).json()["id"] == child["id"]
        assert client.get(slug_url, headers=visitor).status_code == 404
        trail = client.get(view + "/breadcrumbs", headers=authorized).json()
        assert [crumb["title"] for crumb in trail] == ["Démo Wiki", "Child"]
        pages = client.get(
            base,
            headers=authorized,
            params={
                "space_id": privately["id"],
                "is_published": "1",
            },
        ).json()
        assert [page["id"] for page in pages] == [child["id"]]
        assert (
            client.put(view, headers=authorized, json={"slug": "demo-wiki"}).status_code
            == 409
        )
        assert (
            client.put(view, headers=authorized, json={"slug": "updated"}).json()[
                "slug"
            ]
            == "updated"
        )
        assert (
            client.put(
                base + "/" + root["id"],
                headers=authorized,
                json={
                    "parent_id": child["id"],
                },
            ).status_code
            == 400
        )
        assert client.delete(view, headers=visitor).status_code == 404
        assert (
            client.delete(base + "/" + root["id"], headers=authorized).status_code
            == 204
        )
        assert client.get(view, headers=authorized).status_code == 404


async def test_wiki_serializes_parent_changes_and_updates_search(resource_database):
    bonds = _bonds(resource_database)
    if resource_database.provider == "sqlite":
        provider = SQLiteSearch(resource_database)
    else:
        from molecule_api.bonds.postgresql_search import PostgreSQLSearch

        provider = PostgreSQLSearch(resource_database)
    bonds.bond("search", provider)
    app = create_app(bonds, [WIKI_PAGE])
    wiki = bonds.require("wiki-page", as_type=WikiPages)
    owner = str(uuid4())
    async with app.router.lifespan_context(app):
        space = await wiki.store.create(
            "wiki_spaces",
            {
                "id": str(uuid4()),
                "owner_id": owner,
                "name": "Documents",
                "slug": "documents",
            },
        )
        space_id = space["id"]
        left, right = await asyncio.gather(
            wiki.create(
                PageCreate(space_id=space_id, title="Left", body="Unique paragraph"),
                owner,
            ),
            wiki.create(PageCreate(space_id=space_id, title="Right"), owner),
        )
        first = await provider.get_document("wiki_pages", left["id"])
        assert first and first["title"] == "Left"
        changes = await asyncio.gather(
            wiki.update(left, PagePatch(parent_id=right["id"]), owner),
            wiki.update(right, PagePatch(parent_id=left["id"]), owner),
            return_exceptions=True,
        )
        assert sum(isinstance(result, ApiError) for result in changes) == 1
        assert await wiki.count(space_id) == 2
        pages = await wiki.list_pages(space_id)
        root = next(page for page in pages if page["parent_id"] is None)
        await wiki.delete(root, owner)
        assert await wiki.count(space_id) == 0
        assert await provider.get_document("wiki_pages", left["id"]) is None
        assert await provider.get_document("wiki_pages", right["id"]) is None


async def test_deleting_legacy_parent_preserves_the_other_spaces_page(
    resource_database,
):
    schema = files("molecule_api").joinpath("schemas", "wiki_pages.sql").read_text()
    legacy_schema = schema.replace(
        'FOREIGN KEY ("space_id", "parent_id") REFERENCES "wiki_pages" ("space_id", "id")',
        'FOREIGN KEY ("parent_id") REFERENCES "wiki_pages" ("id")',
    )
    assert schema != legacy_schema
    await resource_database.open()
    try:
        await resource_database.migrate([legacy_schema])
        store = DataStore(resource_database)
        service = WikiPages(store, Search(BondRegistry()))
        owner, other = str(uuid4()), str(uuid4())
        first, second = str(uuid4()), str(uuid4())
        for identifier, user, name in (
            (first, owner, "owner"),
            (second, other, "other"),
        ):
            await store.create(
                "wiki_spaces",
                {"id": identifier, "owner_id": user, "name": name, "slug": name},
            )
        parent = await service.create(PageCreate(space_id=first, title="Parent"), owner)
        legacy_child = await store.create(
            "wiki_pages",
            {
                "space_id": second,
                "parent_id": parent["id"],
                "slug": "child",
                "title": "Child",
            },
        )
        await service.delete(parent, owner)
        assert await service.get(parent["id"]) is None
        preserved = await service.get(legacy_child["id"])
        assert (
            preserved
            and preserved["space_id"] == second
            and preserved["parent_id"] is None
        )
    finally:
        await resource_database.close()
