"""Verify polymorphic follow relationships and personalized article feeds."""

import asyncio
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.follows import Follows
from molecule_api.server import ARTICLE, FOLLOW, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_follow_service_is_idempotent_under_concurrent_writes(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [FOLLOW])
    viewer, author = str(uuid4()), str(uuid4())
    follows = bonds.require("follow", as_type=Follows)

    async with app.router.lifespan_context(app):
        created = await asyncio.gather(
            *(follows.follow(viewer, "user", author) for _ in range(5))
        )
        assert len({row["id"] for row in created}) == 1
        await follows.follow(viewer, "project", author)
        assert await follows.get_followed_ids(
            viewer, "user", [author, author, "ignored"]
        ) == {author}
        assert await follows.get_followed_ids(None, "user", [author]) == set()
        assert await follows.is_following(viewer, "user", author)
        assert not await follows.is_following(None, "user", author)
        assert await follows.get_follower_count("user", author) == 1
        assert await follows.get_following_count(viewer) == 2
        assert (await follows.get_following(viewer, limit=1, offset=1))["total"] == 2


def test_follow_endpoints_and_publication_filtered_feed(resource_database):
    bonds = _bonds(resource_database)
    with TestClient(create_app(bonds, [USER, ARTICLE, FOLLOW])) as client:
        author = client.post(
            "/api/users", json={"username": "writer", "password": "valid-password"}
        )
        viewer = client.post(
            "/api/users", json={"username": "reader", "password": "valid-password"}
        )
        assert author.status_code == viewer.status_code == 201
        author_id = author.json()["user"]["id"]
        author_headers = {"Authorization": author.headers["authorization"]}
        viewer_headers = {"Authorization": viewer.headers["authorization"]}
        client.cookies.clear()
        for title, status in (
            ("Published story", "published"),
            ("Private draft", "draft"),
        ):
            response = client.post(
                "/api/articles",
                headers=author_headers,
                json={"title": title, "body": "Example article", "status": status},
            )
            assert response.status_code == 201

        assert client.get("/api/articles/feed").status_code == 401
        assert (
            client.get("/api/articles/feed", headers=viewer_headers).json()["total"]
            == 0
        )
        assert client.post(f"/api/follow/user/{author_id}").status_code == 401
        # A username and another resource type do not match an article author ID.
        for target in ("user/writer", f"project/{author_id}"):
            assert (
                client.post(f"/api/follow/{target}", headers=viewer_headers).status_code
                == 201
            )
        assert (
            client.get("/api/articles/feed", headers=viewer_headers).json()["total"]
            == 0
        )

        url = f"/api/follow/user/{author_id}"
        followed = client.post(url, headers=viewer_headers)
        assert followed.status_code == 201
        again = client.post(url, headers=viewer_headers)
        assert again.json()["id"] == followed.json()["id"]
        check_url = f"/api/follow/check/user/{author_id}"
        assert client.get(check_url, headers=viewer_headers).json() == {
            "following": True
        }
        followers = client.get(f"/api/user/{author_id}/followers?limit=1").json()
        assert followers["total"] == followers["limit"] == 1
        assert followers["data"][0]["id"] == followed.json()["id"]
        assert (
            client.get("/api/following?limit=1", headers=viewer_headers).json()["total"]
            == 3
        )

        feed = client.get("/api/articles/feed?limit=1", headers=viewer_headers).json()
        assert feed["total"] == feed["limit"] == 1
        assert [row["slug"] for row in feed["data"]] == ["published-story"]
        assert client.get(
            "/api/articles/feed?offset=1", headers=viewer_headers
        ).json() == {
            "data": [],
            "total": 1,
            "limit": 20,
            "offset": 1,
        }
        assert client.delete(url, headers=viewer_headers).status_code == 204
        assert client.delete(url, headers=viewer_headers).status_code == 204
        assert client.get(check_url, headers=viewer_headers).json() == {
            "following": False
        }
        assert (
            client.get("/api/articles/feed", headers=viewer_headers).json()["total"]
            == 0
        )


def test_follow_errors_preserve_public_operation_keys(resource_database, monkeypatch):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, FOLLOW])
    failure_detail = f"database fixture detail {uuid4().hex}"

    async def fail(*args, **kwargs):
        raise RuntimeError(failure_detail)

    with TestClient(app) as client:
        viewer = client.post(
            "/api/users", json={"username": "viewer", "password": "valid-password"}
        )
        assert viewer.status_code == 201
        authorization = {"Authorization": viewer.headers["authorization"]}
        client.cookies.clear()
        target = f"project/{uuid4()}"
        service = bonds.require("follow", as_type=Follows)
        for method, path, operation, error_key, message in (
            ("POST", f"/follow/{target}", "follow", "createFailed", "Failed to follow"),
            (
                "DELETE",
                f"/follow/{target}",
                "unfollow",
                "deleteFailed",
                "Failed to unfollow",
            ),
            (
                "GET",
                f"/{target}/followers",
                "get_followers",
                "listFailed",
                "Failed to list followers",
            ),
            (
                "GET",
                "/following",
                "get_following",
                "followingFailed",
                "Failed to list following",
            ),
            (
                "GET",
                f"/follow/check/{target}",
                "is_following",
                "checkFailed",
                "Failed to check follow status",
            ),
        ):
            monkeypatch.setattr(service, operation, fail)
            response = client.request(method, f"/api{path}", headers=authorization)
            assert response.status_code == 500
            assert response.json() == {
                "error": message,
                "errorKey": f"follow.error.{error_key}",
            }
