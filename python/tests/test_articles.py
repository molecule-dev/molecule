"""Exercise published and draft article routes through the ASGI application."""

import os
import secrets
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.server import ARTICLE, USER, create_app


@pytest.fixture(params=["sqlite", "postgresql"])
async def database(request):
    if request.param == "sqlite":
        yield SQLitePool(":memory:")
        return
    url = os.getenv("MOLECULE_TEST_POSTGRESQL_URL")
    if not url:
        pytest.skip("MOLECULE_TEST_POSTGRESQL_URL is required for live article checks")
    import asyncpg

    from molecule_api.bonds.postgresql import PostgreSQLPool

    connection = await asyncpg.connect(url)
    schema = f"test_{uuid4().hex}"
    await connection.execute(f"CREATE SCHEMA {schema}")
    try:
        parts = urlsplit(url)
        query = urlencode([*parse_qsl(parts.query), ("search_path", schema)])
        yield PostgreSQLPool(urlunsplit(parts._replace(query=query)))
    finally:
        await connection.execute(f"DROP SCHEMA {schema} CASCADE")
        await connection.close()


def test_article_writes_visibility_search_and_tag_updates(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER, ARTICLE])) as client:
        author = client.post(
            "/api/users", json={"username": "author", "password": "valid-password"}
        )
        assert author.status_code == 201
        author_header = {"authorization": author.headers["authorization"]}
        other = client.post(
            "/api/users", json={"username": "other", "password": "valid-password"}
        )
        assert other.status_code == 201
        other_header = {"authorization": other.headers["authorization"]}
        created = client.post(
            "/api/articles",
            headers=author_header,
            json={
                "title": "Tags",
                "body": "This has a 100% match",
                "tagList": ["test", "python", "test"],
                "status": "draft",
            },
        )
        assert created.status_code == 201
        article = created.json()
        assert article["slug"] == "tags-2" and article["publishedAt"] is None
        assert article["tagList"] == ["test", "python"]
        assert article["author"]["username"] == "author"
        article_url = "/api/articles/" + article["slug"]
        assert client.get(article_url, headers=other_header).status_code == 404
        assert (
            client.put(
                article_url, headers=other_header, json={"title": "Other"}
            ).status_code
            == 404
        )
        assert (
            client.get(
                "/api/articles", headers=other_header, params={"status": "all"}
            ).json()["total"]
            == 0
        )
        assert (
            client.get(
                "/api/articles", headers=author_header, params={"status": "draft"}
            ).json()["total"]
            == 1
        )
        assert client.get("/api/articles/tags").json() == []
        published = client.put(
            article_url,
            headers=author_header,
            json={"status": "published", "tagList": ["public"]},
        )
        assert published.json()["publishedAt"]
        assert client.get(article_url, headers=other_header).status_code == 200
        assert client.delete(article_url, headers=other_header).status_code == 403
        assert client.get("/api/articles/tags").json() == [
            {"tag": "public", "count": 1}
        ]
        params = {"q": "100% MATCH", "tag": "public"}
        assert client.get("/api/articles", params=params).json()["total"] == 1
        assert client.get("/api/articles", params={"tag": "test"}).json()["total"] == 0
        renamed = client.put(
            article_url, headers=author_header, json={"title": "Renamed title"}
        )
        assert renamed.json()["slug"] == "renamed-title"
        assert (
            client.delete(
                "/api/articles/renamed-title", headers=author_header
            ).status_code
            == 204
        )
        assert client.get("/api/articles/tags").json() == []
