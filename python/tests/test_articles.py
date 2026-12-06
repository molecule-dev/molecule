"""Exercise published and draft article routes through the ASGI application."""

import secrets

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.server import ARTICLE, USER, create_app


def test_article_writes_visibility_search_and_tag_updates(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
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
