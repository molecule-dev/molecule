"""Exercise the shared reaction service and article attachment policies."""

import asyncio
import secrets
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.access import ResourceAccess, ResourceAccessPolicies
from molecule_api.resources.reactions import ReactionRemovalInput, Reactions
from molecule_api.server import ARTICLE, REACTION, USER, create_app
from pydantic import ValidationError


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_reaction_summary_has_no_pagination_cutoff(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [REACTION])
    reactions = bonds.require("reaction", as_type=Reactions)
    viewer, parent = str(uuid4()), str(uuid4())
    async with app.router.lifespan_context(app):
        rows = await asyncio.gather(
            *(reactions.add("issue", parent, viewer, "love") for _ in range(5))
        )
        assert len({row["id"] for row in rows}) == 1
        for _ in range(101):
            await reactions.add("issue", parent, str(uuid4()), "love")
        await reactions.add("issue", parent, viewer, "wow")
        expected = {"love": 102, "wow": 1}
        summary = await reactions.summary("issue", parent, viewer)
        assert summary["total"] == 103
        assert summary["counts"] == await reactions.counts("issue", parent) == expected
        assert set(summary["userReactions"]) == {"love", "wow"}
        await reactions.remove("issue", parent, viewer, "wow")
        assert [
            row["type"] for row in await reactions.for_user("issue", parent, viewer)
        ] == ["love"]
        await reactions.remove("issue", parent, viewer)
        assert await reactions.counts("issue", parent) == {"love": 101}


async def test_resource_policies_are_scoped_and_exact_precedes_wildcard():
    policies = ResourceAccessPolicies()
    unrelated = ResourceAccessPolicies()
    access = ResourceAccess("issue", "id-1", "read")
    assert await policies.allows(access)
    policies.register("article", lambda _: True)
    assert not await policies.allows(access)
    assert await unrelated.allows(access)

    async def allow_named_parent(candidate):
        return candidate.resource_id == "id-1"

    policies.register("*", allow_named_parent)
    policies.register("issue", lambda _: False)
    policies.register("issue", lambda _: True, replace=False)
    assert not await policies.allows(access)
    policies.unregister("issue")
    assert await policies.allows(access)
    assert not await policies.allows(ResourceAccess("issue", "id-2", "create"))
    policies.clear()
    assert await policies.allows(ResourceAccess("issue", "id-2", "create"))


def test_article_favorites_and_reaction_routes_apply_parent_visibility(
    resource_database,
):
    bonds = _bonds(resource_database)
    with TestClient(create_app(bonds, [USER, ARTICLE, REACTION])) as client:
        author = client.post(
            "/api/users", json={"username": "writer", "password": "valid-password"}
        )
        viewer = client.post(
            "/api/users", json={"username": "reader", "password": "valid-password"}
        )
        assert author.status_code == viewer.status_code == 201
        author_headers = {"Authorization": author.headers["authorization"]}
        viewer_headers = {"Authorization": viewer.headers["authorization"]}
        viewer_id = viewer.json()["user"]["id"]
        client.cookies.clear()
        article = client.post(
            "/api/articles",
            headers=author_headers,
            json={"title": "First Post", "body": "Example article", "status": "draft"},
        ).json()
        article_url = "/api/articles/first-post"
        favorites = f"{article_url}/favorite"
        reactions = f"/api/article/{article['id']}/reactions"
        by_slug = "/api/articles/first-post/reactions"
        assert client.get(reactions).status_code == 404
        assert client.get(by_slug, headers=viewer_headers).status_code == 404
        assert client.get(by_slug, headers=author_headers).json()["total"] == 0
        assert client.get("/api/issue/missing/reactions").status_code == 404
        assert (
            client.post(
                reactions, headers=author_headers, json={"type": "love"}
            ).status_code
            == 404
        )
        assert client.post(favorites, headers=author_headers).status_code == 404
        assert client.delete(reactions, headers=viewer_headers).status_code == 404
        assert (
            client.put(
                article_url, headers=author_headers, json={"status": "published"}
            ).status_code
            == 200
        )
        assert client.get(by_slug).status_code == 200
        assert client.post(reactions, json={"type": "love"}).status_code == 401
        assert client.post(favorites).status_code == 401
        invalid = client.post(reactions, headers=viewer_headers, json={"type": ""})
        assert invalid.status_code == 400
        assert invalid.json()["errorKey"] == "reaction.error.validationFailed"

        payload = {"type": "love"}
        original = client.post(reactions, headers=viewer_headers, json=payload)
        duplicate = client.post(reactions, headers=viewer_headers, json=payload)
        assert original.status_code == duplicate.status_code == 201
        assert original.json() == duplicate.json()
        for _ in range(2):
            result = client.post(favorites, headers=viewer_headers)
            assert result.status_code == 200
            assert result.json()["favoritesCount"] == 1 and result.json()["favorited"]
        assert client.get(reactions).json() == {
            "total": 2,
            "counts": {"favorite": 1, "love": 1},
            "userReactions": [],
        }
        page = client.get(
            "/api/articles", params={"favoritedBy": viewer_id}, headers=viewer_headers
        ).json()
        assert page["total"] == 1 and page["data"][0]["favorited"]
        assert (
            client.get(article_url, headers=author_headers).json()["favorited"] is False
        )
        renamed = client.put(
            article_url, headers=author_headers,
            json={"title": "Renamed", "preserveSlug": False},
        )
        assert renamed.json()["favoritesCount"] == 1
        assert client.get("/api/articles/renamed", headers=viewer_headers).json()[
            "favorited"
        ]
        for _ in range(2):
            response = client.delete(
                "/api/articles/renamed/favorite", headers=viewer_headers
            )
            assert (
                response.status_code == 200 and response.json()["favoritesCount"] == 0
            )
        assert (
            client.get("/api/articles", params={"favoritedBy": viewer_id}).json()[
                "total"
            ]
            == 0
        )
        assert client.get(reactions, headers=viewer_headers).json()[
            "userReactions"
        ] == ["love"]
        assert (
            client.delete(
                reactions, headers=viewer_headers, params={"type": "love"}
            ).status_code
            == 204
        )
        assert client.get(reactions).json()["total"] == 0
        assert (
            client.post(reactions, headers=viewer_headers, json=payload).status_code
            == 201
        )
        assert (
            client.delete("/api/articles/renamed", headers=author_headers).status_code
            == 204
        )
        assert client.get(reactions).status_code == 404
        service = bonds.require("reaction", as_type=Reactions)
        assert client.portal is not None
        assert client.portal.call(service.counts, "article", article["id"]) == {}


def test_reaction_validation_uses_javascript_string_length(resource_database):
    bonds = _bonds(resource_database)
    with TestClient(create_app(bonds, [USER, REACTION])) as client:
        signed_up = client.post(
            "/api/users", json={"username": "viewer", "password": "valid-password"}
        )
        assert signed_up.status_code == 201
        headers = {"Authorization": signed_up.headers["authorization"]}
        client.cookies.clear()
        url = f"/api/issue/{uuid4()}/reactions"
        for payload, expected in (
            ({}, "type: Invalid input: expected string, received undefined"),
            ({"type": True}, "type: Invalid input: expected string, received boolean"),
            ({"type": ""}, "type: Too small: expected string to have >=1 characters"),
            (
                {"type": "🙂" * 26},
                "type: Too big: expected string to have <=50 characters",
            ),
        ):
            response = client.post(url, headers=headers, json=payload)
            assert response.status_code == 400
            assert response.json() == {
                "error": expected,
                "errorKey": "reaction.error.validationFailed",
            }
        accepted = client.post(url, headers=headers, json={"type": "🙂" * 25})
        assert accepted.status_code == 201 and accepted.json()["type"] == "🙂" * 25
    assert ReactionRemovalInput().type is None
    with pytest.raises(ValidationError):
        ReactionRemovalInput(type="🙂" * 26)


def test_reaction_errors_preserve_public_operation_keys(resource_database, monkeypatch):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, REACTION])
    fixture_detail = f"database fixture detail {uuid4().hex}"

    async def fail(*args, **kwargs):
        raise RuntimeError(fixture_detail)

    with TestClient(app) as client:
        signed_up = client.post(
            "/api/users", json={"username": "viewer", "password": "valid-password"}
        )
        assert signed_up.status_code == 201
        headers = {"Authorization": signed_up.headers["authorization"]}
        client.cookies.clear()
        url = f"/api/issue/{uuid4()}/reactions"
        service = bonds.require("reaction", as_type=Reactions)
        for method, operation, key, message in (
            ("POST", "add", "createFailed", "Failed to add reaction"),
            ("DELETE", "remove", "deleteFailed", "Failed to remove reaction"),
            ("GET", "summary", "listFailed", "Failed to get reactions"),
        ):
            monkeypatch.setattr(service, operation, fail)
            response = client.request(
                method, url, headers=headers, json={"type": "love"}
            )
            assert response.status_code == 500
            assert response.json() == {
                "error": message,
                "errorKey": f"reaction.error.{key}",
            }
