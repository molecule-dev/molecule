"""Exercise activity feed sessions, filtering, and per-user seen positions."""

import asyncio
import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.activity_feed import ActivityFeed, ActivityInput
from molecule_api.server import ACTIVITY_FEED, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_seen_updates_are_atomic(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [ACTIVITY_FEED])
    feed = bonds.require("activity-feed", as_type=ActivityFeed)
    user = str(uuid4())
    async with app.router.lifespan_context(app):
        entry = await feed.log(
            user,
            ActivityInput(
                action="publish", resourceType="article", resourceId="welcome"
            ),
        )
        assert await feed.unseen_count(user) == 1
        await asyncio.gather(*(feed.mark_seen(user, entry["id"]) for _ in range(8)))
        assert await feed.unseen_count(user) == 0
        assert await feed.store.count("activity_seen_status", userId=user) == 1
        assert await feed.unseen_count(str(uuid4())) == 1


def test_activity_routes_use_the_session_actor_and_keep_seen_state_separate(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, ACTIVITY_FEED])
    feed = bonds.require("activity-feed", as_type=ActivityFeed)
    with TestClient(app) as client:
        headers = []
        for name in ("activity-author", "activity-viewer"):
            account = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert account.status_code == 201
            headers.append({"Authorization": account.headers["authorization"]})
        author, viewer = headers
        client.cookies.clear()
        url = "/api/activities"
        assert client.get(url + "/feed").status_code == 401
        assert (
            client.get(url + "/article/welcome").json()["errorKey"]
            == "auth.unauthorized"
        )
        assert client.post(url, headers=author, json={}).status_code == 400
        spoofed = str(uuid4())
        payload = {
            "action": "publish",
            "resourceType": "article",
            "resourceId": "welcome",
            "metadata": {"draft": False, "audience": ["team"], "previous": None},
            "actorId": spoofed,
        }
        created = client.post(url, headers=author, json=payload)
        assert created.status_code == 201
        row = created.json()
        assert row["actorId"] != spoofed
        assert row["metadata"] == payload["metadata"]
        next_row = client.post(
            url,
            headers=viewer,
            json={
                "action": "update",
                "resourceType": "project",
                "resourceId": "roadmap",
            },
        ).json()
        assert next_row["actorId"] != row["actorId"]
        stamp = datetime(2026, 12, 1, tzinfo=UTC)
        client.portal.call(
            lambda: feed.store.update("activities", {"createdAt": stamp}, id=row["id"])
        )
        client.portal.call(
            lambda: feed.store.update(
                "activities",
                {"createdAt": stamp + timedelta(seconds=1)},
                id=next_row["id"],
            )
        )
        timeline = client.get(url + "/article/welcome", headers=viewer).json()
        assert [activity["id"] for activity in timeline["data"]] == [row["id"]]
        first = client.get(url + "/feed", headers=author, params={"limit": 1}).json()
        assert [activity["id"] for activity in first["data"]] == [next_row["id"]]
        assert first["total"] == 2 and first["limit"] == 1
        matches = client.get(
            url + "/feed",
            headers=viewer,
            params={"resourceType": "article", "action": "update"},
        ).json()
        assert matches["data"] == [] and matches["total"] == 0
        assert client.get(url + "/unseen", headers=author).json() == {"count": 2}
        assert (
            client.post(
                url + "/seen", headers=author, json={"upToId": "invalid"}
            ).status_code
            == 400
        )
        assert (
            client.post(
                url + "/seen", headers=author, json={"upToId": row["id"]}
            ).status_code
            == 204
        )
        assert client.get(url + "/unseen", headers=author).json() == {"count": 1}
        assert client.get(url + "/unseen", headers=viewer).json() == {"count": 2}
        assert (
            client.post(
                url + "/seen", headers=author, json={"upToId": str(uuid4())}
            ).status_code
            == 204
        )
        assert client.get(url + "/unseen", headers=author).json() == {"count": 2}
