"""Exercise published and draft article routes through the ASGI application."""

import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.bonds.sqlite_search import SQLiteSearch
from molecule_api.database import DataStore
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.access import ResourceAccess, ResourceAccessPolicies
from molecule_api.resources.article_search import ArticleSearch
from molecule_api.resources.articles import ArticleCreate, ArticleRoutes, ArticleUpdate
from molecule_api.server import ARTICLE, FOLLOW, REACTION, USER, create_app
from molecule_api.session import AuthOptions, Sessions


async def test_original_mounted_article_routes(compare_mounted_resource):
    path = "/tags-2"
    await compare_mounted_resource(
        "article",
        None,
        ("users.sql", "articles.sql", "follows.sql", "reactions.sql"),
        ARTICLE,
        [
            ["POST", "", "none", {"title": "Guest", "body": "Private"}],
            [
                "POST",
                "",
                "owner",
                {
                    "title": "Tags",
                    "body": "This has a 100% match",
                    "tagList": ["test", "article", "test"],
                    "status": "draft",
                    "metadata": {"browserOnly": True},
                },
            ],
            ["GET", "?status=draft", "none", None],
            ["GET", "?status=all&authorId=:owner", "observer", None],
            ["GET", path, "observer", None],
            ["GET", path, "owner", None],
            ["GET", "?status=draft", "owner", None],
            ["GET", "/tags", "none", None],
            ["POST", path + "/favorite", "owner", None],
            ["GET", "/feed", "observer", None],
            ["PUT", path, "owner", {"status": "published", "tagList": ["public"]}],
            ["GET", path, "none", None],
            ["GET", "/feed", "observer", None],
            ["GET", "/feed", "owner", None],
            ["POST", path + "/favorite", "observer", None],
            ["POST", path + "/favorite", "observer", None],
            ["GET", "?favoritedBy=:observer", "observer", None],
            ["GET", path, "none", None],
            ["DELETE", path + "/favorite", "observer", None],
            ["GET", "?tag=public&q=100%25%20MATCH", "none", None],
            ["GET", "?tag=test", "none", None],
            ["GET", "/tags", "none", None],
            ["PUT", path, "owner", {"title": "Renamed title"}],
            [
                "PUT",
                path,
                "owner",
                {"title": "Changed permalink", "preserveSlug": False},
            ],
            ["GET", path, "none", None],
            ["DELETE", "/changed-permalink", "observer", None],
            ["DELETE", "/changed-permalink", "owner", None],
            ["GET", "/tags", "none", None],
        ],
        generated_timestamps=("publishedAt",),
        original_public_profiles=True,
        original_scaffold_router=True,
        original_scaffold_features=("followsRouter", "reactionsRouter"),
        additional_features=(FOLLOW, REACTION),
        fixture_rows=(
            (
                "follows",
                {"followerId": ":observer", "targetType": "user", "targetId": ":owner"},
            ),
        ),
        same_database_engine=True,
    )


async def test_original_article_service_and_attachment_policy(
    resource_database, run_original_resource_database
):
    author = "11111111-2222-4555-8222-111111111111"
    tags = [" intro ", "", "intro", *(f"tag{index:02}" for index in range(25))]
    expected = await run_original_resource_database(
        "article",
        r"""
        try {
          const {author, tags} = data;
          let search;
          if (!data.postgresUrl) {
            search = await import('@molecule/api-search');
            const {createProvider} = await import('@molecule/api-search-sqlite');
            search.setProvider(createProvider());
          }
          const input = {title:'Feed',body:'Trust the service',status:'draft',tagList:tags,
            metadata:{coverImageUrl:'/cover.jpg'}};
          const article = await provider.createArticle(author, input);
          const project = row => row ? {slug:row.slug,status:row.status,tags:row.tagList,metadata:row.metadata} : null;
          const draft = await provider.getArticleById(article.id, author);
          const hidden = await provider.getArticleBySlug(article.slug);
          const checks = [['read',article.slug,null],['read',article.id,author],
            ['create',article.slug,author],['moderate',article.id,author]];
          const attachment = () => Promise.all(checks.map(([action, resourceId, viewerId]) =>
            provider.checkArticleResourceAccess({action, resourceId, viewerId})));
          const before = await attachment();
          const next = await provider.uniqueArticleSlug('Feed');
          const updated = await provider.updateArticle(article.slug, author, {status:'published'});
          const after = await attachment();
          const page = await provider.listArticles({q:'  trust  ',tag:'intro'});
          const counts = await provider.popularTags(2);
          const result = await provider.deleteArticle(article.slug, author);
          const removedDocument = search ? (await search.getDocument('articles',article.id)) === null : null;
          console.log(JSON.stringify({draft:project(draft),hidden,before,after,next,
            updated:project(updated.article),page:page.data.map(project),counts,
            deleted:result.status === 'ok' && (await provider.findArticleRow(article.slug)) === null,
            removedDocument}));
        } finally { await pool.end(); }
        """,
        ("articles.sql", "reactions.sql"),
        {"author": author, "tags": tags},
    )
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    key = secrets.token_hex(32)
    tokens = JwtSessionTokens(key, key, "HS256")
    bonds.bond("jwt", tokens)
    app = create_app(bonds, [ARTICLE])
    store = app.state.store
    search = (
        SQLiteSearch(resource_database)
        if resource_database.provider == "sqlite"
        else None
    )
    service = ArticleRoutes(
        store,
        Sessions(store, tokens, AuthOptions()),
        author_profiles=False,
        search=ArticleSearch(search) if search else None,
    )

    def project(row):
        return (
            {
                "slug": row["slug"],
                "status": row["status"],
                "tags": row["tagList"],
                "metadata": row["metadata"],
            }
            if row
            else None
        )

    async with app.router.lifespan_context(app):
        article = await service.create_article(
            author,
            ArticleCreate(
                title="Feed",
                body="Trust the service",
                status="draft",
                tagList=tags,
                metadata={"coverImageUrl": "/cover.jpg"},
            ),
        )
        draft = await service.get_article_by_id(article["id"], author)
        hidden = await service.get_article_by_slug(article["slug"])
        access = ResourceAccessPolicies()
        service.register_article_resource_access(access)
        checks = [
            ResourceAccess("article", article["slug"], "read"),
            ResourceAccess("articles", article["id"], "read", author),
            ResourceAccess("article", article["slug"], "create", author),
            ResourceAccess("articles", article["id"], "moderate", author),
        ]
        before = [await access.allows(check) for check in checks]
        next_slug = await service.unique_article_slug("Feed")
        updated = await service.update_article(
            article["slug"], author, ArticleUpdate(status="published")
        )
        after = [await access.allows(check) for check in checks]
        page = await service.list_articles(search="  trust  ", tag="intro")
        counts = await service.popular_tags(2)
        await service.delete_article(article["slug"], author)
        assert {
            "draft": project(draft),
            "hidden": hidden,
            "before": before,
            "after": after,
            "next": next_slug,
            "updated": project(updated),
            "page": [project(row) for row in page["data"]],
            "counts": counts,
            "deleted": await service.find_article_row(article["slug"]) is None,
            "removedDocument": (
                await search.get_document("articles", article["id"]) is None
                if search
                else None
            ),
        } == expected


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
        assert (
            client.get("/api/articles", params={"status": "draft"}).status_code == 401
        )
        assert client.get("/api/articles/feed").status_code == 404
        cross_author = client.get(
            "/api/articles",
            headers=other_header,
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
        assert (
            client.get("/api/articles", params={"q": " public "}).json()["total"] == 1
        )
        assert (
            client.get("/api/articles", params={"limit": "0 items"}).json()["limit"]
            == 1
        )
        preserved = client.put(
            article_url, headers=author_header, json={"title": "Renamed title"}
        )
        assert preserved.json()["slug"] == article["slug"]
        renamed = client.put(
            article_url,
            headers=author_header,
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
            "/api/users",
            json={"username": "limited-writer", "password": "valid-password"},
        )
        assert signup.status_code == 201
        headers = {"Authorization": signup.headers["authorization"]}
        article = client.post(
            "/api/articles",
            headers=headers,
            json={"title": "Article", "body": "Published"},
        )
        assert (
            article.status_code == 201 and article.headers["ratelimit-remaining"] == "0"
        )
        blocked = client.put(
            "/api/articles/article", headers=headers, json={"title": "New title"}
        )
        assert blocked.status_code == 429
        assert blocked.json()["errorKey"] == "rateLimit.error.tooManyRequests"
        assert (
            client.delete("/api/articles/article", headers=headers).status_code == 429
        )
        assert client.get("/api/articles/article").json()["title"] == "Article"


async def test_trusted_article_service_preserves_metadata_and_decodes_old_rows(
    resource_database,
):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, ARTICLE])
    store = DataStore(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    service = ArticleRoutes(
        store, Sessions(store, tokens, AuthOptions()), author_profiles=True
    )
    async with app.router.lifespan_context(app):
        author = await store.create("users", {"id": str(uuid4()), "username": "editor"})
        created = await service.create_article(
            author["id"],
            ArticleCreate(
                title="Article",
                body="Published",
                metadata={"coverImageUrl": "/cover.jpg"},
            ),
        )
        assert created["metadata"] == {"coverImageUrl": "/cover.jpg"}
        renamed = await service.update_article(
            created["slug"],
            author["id"],
            ArticleUpdate(
                title="Renamed",
                metadata={"trusted": True},
            ),
        )
        assert renamed["slug"] == "renamed" and renamed["metadata"] == {"trusted": True}
        await store.update(
            "articles",
            {
                "tagList": '["retained", 17, null]',
                "metadata": "invalid",
            },
            id=created["id"],
        )
        restored = await service.update_article(
            renamed["slug"], author["id"], ArticleUpdate()
        )
        assert restored["tagList"] == ["retained"] and "metadata" not in restored
