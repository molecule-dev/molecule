"""Exercise published and draft article routes through the ASGI application."""

import secrets
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.database import DataStore
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.articles import ArticleCreate, ArticleRoutes, ArticleUpdate
from molecule_api.server import ARTICLE, USER, create_app
from molecule_api.session import AuthOptions, Sessions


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
                "metadata": {"browserOnly": True},
            },
        )
        assert created.status_code == 201
        article = created.json()
        assert article["slug"] == "tags-2" and article["publishedAt"] is None
        assert article["tagList"] == ["test", "python"]
        assert article["author"]["username"] == "author"
        assert "metadata" not in article
        client.cookies.clear()
        assert client.get("/api/articles", params={"status": "draft"}).status_code == 401
        assert client.get("/api/articles/feed").status_code == 404
        cross_author = client.get(
            "/api/articles", headers=other_header,
            params={"status": "all", "authorId": article["authorId"]},
        )
        assert cross_author.status_code == 403
        assert cross_author.json()["errorKey"] == "article.error.notAuthor"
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
        assert client.get("/api/articles", params={"q": " public "}).json()["total"] == 1
        assert client.get("/api/articles", params={"limit": "0 items"}).json()["limit"] == 1
        preserved = client.put(
            article_url, headers=author_header, json={"title": "Renamed title"}
        )
        assert preserved.json()["slug"] == article["slug"]
        renamed = client.put(
            article_url, headers=author_header,
            json={"title": "Changed permalink", "preserveSlug": False},
        )
        assert renamed.json()["slug"] == "changed-permalink"
        assert (
            client.delete(
                "/api/articles/changed-permalink", headers=author_header
            ).status_code
            == 204
        )
        assert client.get("/api/articles/tags").json() == []



def test_article_writes_share_authenticated_rate_budget(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("rate-limit", MemoryRateLimit(RateLimitOptions(maximum=1)))
    with TestClient(create_app(bonds, [USER, ARTICLE])) as client:
        signup = client.post(
            "/api/users", json={"username": "limited-writer", "password": "valid-password"}
        )
        assert signup.status_code == 201
        headers = {"Authorization": signup.headers["authorization"]}
        article = client.post(
            "/api/articles", headers=headers, json={"title": "Article", "body": "Published"}
        )
        assert article.status_code == 201 and article.headers["ratelimit-remaining"] == "0"
        blocked = client.put("/api/articles/article", headers=headers, json={"title": "New title"})
        assert blocked.status_code == 429
        assert blocked.json()["errorKey"] == "rateLimit.error.tooManyRequests"
        assert client.delete("/api/articles/article", headers=headers).status_code == 429
        assert client.get("/api/articles/article").json()["title"] == "Article"


async def test_trusted_article_service_preserves_metadata_and_decodes_old_rows(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, ARTICLE])
    store = DataStore(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    service = ArticleRoutes(store, Sessions(store, tokens, AuthOptions()), author_profiles=True)
    async with app.router.lifespan_context(app):
        author = await store.create("users", {"id": str(uuid4()), "username": "editor"})
        created = await service.create_article(author["id"], ArticleCreate(
            title="Article", body="Published", metadata={"coverImageUrl": "/cover.jpg"},
        ))
        assert created["metadata"] == {"coverImageUrl": "/cover.jpg"}
        renamed = await service.update_article(created["slug"], author["id"], ArticleUpdate(
            title="Renamed", metadata={"trusted": True},
        ))
        assert renamed["slug"] == "renamed" and renamed["metadata"] == {"trusted": True}
        await store.update("articles", {
            "tagList": '["retained", 17, null]', "metadata": "invalid",
        }, id=created["id"])
        restored = await service.update_article(renamed["slug"], author["id"], ArticleUpdate())
        assert restored["tagList"] == ["retained"] and "metadata" not in restored
