"""Review ownership, public rating statistics, and concurrent helpful voting."""

import asyncio
import secrets
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.http import ApiError
from molecule_api.resources.reviews import CreateReviewInput, Reviews
from molecule_api.server import REVIEW, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_reviews_concurrent_creation_and_helpful_updates(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [REVIEW])
    reviews = bonds.require("review", as_type=Reviews)
    author, voter, second_voter = (str(uuid4()) for _ in range(3))
    async with app.router.lifespan_context(app):
        body = CreateReviewInput(rating=4, title="Good", body="Solid fixture")
        results = await asyncio.gather(
            *(
                reviews.create_review("product", "external-id", author, body)
                for _ in range(4)
            ),
            return_exceptions=True,
        )
        records = [result for result in results if isinstance(result, dict)]
        assert len(records) == 1
        assert len([result for result in results if isinstance(result, ApiError)]) == 3
        id_ = str(records[0]["id"])
        await asyncio.gather(
            *(
                reviews.mark_helpful(id_, owner)
                for owner in [voter] * 7 + [second_voter]
            )
        )
        assert (await reviews.get_review_by_id(id_))["helpful"] == 2
        assert await reviews.store.count("review_helpful", reviewId=id_) == 2


def test_review_routes_polymorphic_public_reads_stats_and_author_only_mutations(
    resource_database,
):
    app = create_app(_bonds(resource_database), [USER, REVIEW])
    with TestClient(app) as client:
        issued = []
        for name in ("review-author", "review-reader"):
            account = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert account.status_code == 201
            issued.append(account.json()["accessToken"])
        client.cookies.clear()
        author, reader = ({"Authorization": f"Bearer {token}"} for token in issued)
        root = "/api/product/catalog-sku/reviews"
        assert client.get(root + "/rating").json() == {
            "average": 0,
            "count": 0,
            "distribution": {str(n): 0 for n in range(1, 6)},
        }
        payload = {
            "rating": 5,
            "title": "Good & clear",
            "body": "Machine-checked fixture",
        }
        assert client.post(root, json=payload).status_code == 401
        assert (
            client.post(root, headers=author, json={**payload, "rating": 0}).status_code
            == 400
        )
        review = client.post(root, headers=author, json=payload).json()
        item = "/api/reviews/" + review["id"]
        assert client.get(item).json() == review
        response = client.post(root, headers=reader, json={**payload, "rating": 2})
        assert response.status_code == 201
        assert (
            client.post(
                "/api/course/catalog-sku/reviews", headers=author, json=payload
            ).status_code
            == 201
        )
        page = client.get(
            root, params={"sortBy": "rating", "sortDirection": "asc", "limit": 1}
        ).json()
        assert page["data"][0]["rating"] == 2 and page["total"] == 2
        rating = client.get(root + "/rating").json()
        assert rating == {
            "average": 3.5,
            "count": 2,
            "distribution": {"1": 0, "2": 1, "3": 0, "4": 0, "5": 1},
        }
        assert client.put(item, headers=reader, json={"rating": 1}).status_code == 404
        assert client.delete(item, headers=reader).status_code == 404
        assert client.post(item + "/helpful", headers=reader).status_code == 204
        assert client.post(item + "/helpful", headers=reader).status_code == 204
        assert client.get(item).json()["helpful"] == 1
        assert (
            client.put(item, headers=author, json={"rating": 3}).json()["rating"] == 3
        )
        assert client.get(root + "/rating").json()["average"] == 2.5
        assert client.delete(item, headers=author).status_code == 204
        assert client.get(item).status_code == 404


async def test_review_routes_match_original_express(compare_mounted_resource):
    root = "/product/fixture-sku/reviews"
    alternate = "/course/fixture-sku/reviews"
    detail = "/reviews/:id"
    body = {"rating": 5, "title": "Good", "body": "Fixture"}
    await compare_mounted_resource(
        "review",
        None,
        "reviews.sql",
        REVIEW,
        [
            ["GET", root + "/rating", "none", None],
            ["POST", root, "none", body],
            ["POST", root, "owner", {**body, "rating": 0}],
            ["POST", root, "owner", {**body, "rating": 1.2, "title": ""}],
            ["POST", root, "owner", {**body, "rating": 1e17, "body": None}],
            ["POST", root, "owner", body, "id"],
            ["POST", root, "owner", body, "duplicate"],
            ["POST", root, "observer", {**body, "rating": 2}, "second"],
            ["POST", alternate, "owner", body, "course"],
            ["GET", root + "?sortBy=rating&sortDirection=asc&limit=1", "none", None],
            ["GET", root + "/rating", "none", None],
            ["GET", detail, "none", None],
            ["PUT", detail, "observer", {"rating": 1}],
            ["PUT", detail, "owner", {"title": "🙂" * 101, "rating": None}],
            ["PUT", detail, "owner", {"title": "🙂" * 101}],
            ["DELETE", detail, "observer", None],
            ["POST", detail + "/helpful", "observer", None],
            ["POST", detail + "/helpful", "observer", None],
            ["GET", detail, "none", None],
            ["PUT", detail, "owner", {"rating": 3}],
            ["GET", root + "/rating", "none", None],
            ["DELETE", detail, "owner", None],
            ["GET", detail, "none", None],
        ],
        same_database_engine=True,
        path_prefix="",
    )
