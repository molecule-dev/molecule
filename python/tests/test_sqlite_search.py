"""Exercise the search facade and the SQLite FTS5 wire contract."""

import asyncio
import secrets

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.postgresql_search import PostgreSQLSearch
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.sqlite_search import SQLiteSearch
from molecule_api.search import Search
from molecule_api.server import ARTICLE, USER, create_app


async def test_sqlite_search_browse_prefix_filters_facets_and_snippet_safety(tmp_path):
    database = SQLitePool(str(tmp_path / "search.db"))
    facade = Search(BondRegistry())
    assert not facade.has_provider()
    with pytest.raises(LookupError):
        await facade.search("products", {"text": ""})
    provider = SQLiteSearch(database)
    facade.set_provider(provider)
    assert facade.get_provider() is provider and facade.has_provider()
    await database.open()
    try:
        schema = {"fields": {"title": "text"}, "searchableFields": ["title", "tags"]}
        await asyncio.gather(
            *(facade.create_index("products", schema) for _ in range(3))
        )
        lamp = {
            "title": "<img> Lamp",
            "category.name": "Lighting",
            "available": True,
            "price": 10,
        }
        await facade.index("products", "one", lamp)
        batch = await facade.bulk_index(
            "products",
            [
                {
                    "id": "two",
                    "document": {
                        "title": "Lampshade",
                        "category.name": "Lighting",
                        "available": False,
                        "price": 2,
                    },
                },
                {
                    "id": "three",
                    "document": {
                        "title": "Desk",
                        "category.name": "Furniture",
                        "description": "Secret lamp",
                        "tags": ["home", "office"],
                    },
                },
                {"id": "invalid", "document": {"price": float("nan")}},
            ],
        )
        assert batch == {"indexed": 2, "failed": 1, "errors": {"invalid": "ValueError"}}
        assert await facade.get_document("products", "one") == lamp
        query = await facade.search("products", {"text": "lamp", "highlight": True})
        assert query["total"] == 2
        lamp_hit = next(hit for hit in query["hits"] if hit["id"] == "one")
        assert lamp_hit["highlights"] == {"_content": ["&lt;img&gt; <em>Lamp</em>"]}
        browse = await facade.search(
            "products",
            {
                "text": "   ",
                "sort": [{"field": "price", "direction": "asc"}],
                "filters": {"category.name": "Lighting"},
                "facets": ["available"],
                "page": 2,
                "perPage": 1,
            },
        )
        assert browse["total"] == 2 and browse["hits"][0]["id"] == "one"
        assert browse["facets"]["available"] == [
            {"value": "false", "count": 1},
            {"value": "true", "count": 1},
        ]
        assert (await facade.search("products", {"text": "! & ( )"}))["total"] == 0
        assert (await facade.search("products", {"text": "offi"}))["hits"][0][
            "id"
        ] == "three"
        assert await facade.suggest("products", "lamp", {"fields": ["absent"]}) == []
        assert (await facade.suggest("products", "off", {"fields": ["title"]}))[0][
            "text"
        ] == "Desk"
        await facade.index("products", "one", {"title": "Pendant"})
        assert (await facade.search("products", {"text": "lamp"}))["total"] == 1
        await facade.delete_document("products", "one")
        await provider.bulk_delete("products", ["two", "missing", "two"])
        assert (await facade.search("products", {"text": "", "perPage": 0}))[
            "total"
        ] == 1
        with pytest.raises(ValueError, match="perPage"):
            await facade.search("products", {"text": "", "perPage": -1})
        await facade.create_index("Products!")
        await facade.delete_index("products")
        await facade.create_index("products")
        assert (await facade.search("Products!", {"text": ""}))["total"] == 0
        assert await facade.get_document("products", "three") is None
    finally:
        await database.close()


def test_optional_article_search_bond_indexes_writes_and_enforces_visibility(
    resource_database,
):
    database = resource_database
    bonds = BondRegistry()
    secret = secrets.token_hex(32)
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(secret, secret, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    provider = (
        SQLiteSearch(database)
        if isinstance(database, SQLitePool)
        else PostgreSQLSearch(database)
    )
    Search(bonds).set_provider(provider)
    with TestClient(create_app(bonds, [USER, ARTICLE])) as client:
        created = client.post(
            "/api/users", json={"username": "writer", "password": "valid-password"}
        )
        assert created.status_code == 201
        headers = {"Authorization": created.headers["authorization"]}
        client.cookies.clear()
        public = client.post(
            "/api/articles",
            headers=headers,
            json={
                "title": "Visible",
                "body": "This has a 100% measure",
                "tagList": ["orchards"],
            },
        )
        assert public.status_code == 201
        draft = client.post(
            "/api/articles",
            headers=headers,
            json={
                "title": "Private",
                "body": "Draft",
                "tagList": ["orchards"],
                "status": "draft",
            },
        )
        assert draft.status_code == 201
        # A partial match in tags is visible only with the full-text search bond.
        assert client.get("/api/articles", params={"q": "orch"}).json()["total"] == 1
        assert (
            client.get(
                "/api/articles", params={"q": "orch", "status": "all"}, headers=headers
            ).json()["total"]
            == 2
        )
        assert client.get("/api/articles", params={"q": "%"}).json()["total"] == 1
        assert (
            client.put(
                "/api/articles/visible", headers=headers, json={"tagList": ["garden"]}
            ).status_code
            == 200
        )
        assert client.get("/api/articles", params={"q": "orch"}).json()["total"] == 0
        assert client.get("/api/articles", params={"q": "gard"}).json()["total"] == 1
        assert (
            client.delete("/api/articles/visible", headers=headers).status_code == 204
        )
        assert client.portal is not None
        assert (
            client.portal.call(provider.get_document, "articles", public.json()["id"])
            is None
        )
