"""Exercise activity feed sessions, filtering, and per-user seen positions."""

import asyncio
import json
import os
import secrets
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from shutil import which
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.activity_feed import (
    ActivityFeed,
    ActivityFeedRoutes,
    ActivityInput,
)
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
    monkeypatch,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, ACTIVITY_FEED])
    feed = bonds.require("activity-feed", as_type=ActivityFeed)
    with TestClient(app, raise_server_exceptions=False) as client:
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
        params = [("limit", "\ufeff1item"), ("limit", "2"), ("offset", "-3items")]
        page = client.get(url + "/feed", headers=author, params=params).json()
        assert page == {**first, "offset": -3}
        matches = client.get(
            url + "/feed",
            headers=viewer,
            params={"resourceType": "article", "action": "update"},
        ).json()
        assert matches["data"] == [] and matches["total"] == 0
        assert client.get(url + "/unseen", headers=author).json() == {"count": 2}

        async def unavailable(*_args, **_kwargs):
            raise OSError("Private fixture diagnostic.")

        for operation, method, route, body, key, message in (
            ("log", "POST", "", payload, "log", "log activity"),
            ("get_feed", "GET", "/feed", None, "feed", "get activity feed"),
            ("unseen_count", "GET", "/unseen", None, "unseen", "get unseen count"),
            (
                "mark_seen",
                "POST",
                "/seen",
                {"upToId": row["id"]},
                "markSeen",
                "mark activities as seen",
            ),
            (
                "get_timeline",
                "GET",
                "/article/welcome",
                None,
                "timeline",
                "get timeline",
            ),
        ):
            with monkeypatch.context() as patch:
                patch.setattr(ActivityFeed, operation, unavailable)
                result = client.request(method, url + route, headers=author, json=body)
            assert result.status_code == 500
            assert result.json() == {
                "error": f"Failed to {message}",
                "errorKey": f"activityFeed.error.{key}Failed",
            }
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


def test_activity_route_definitions_and_body_errors_match_typescript(resource_database):
    node = which("node")
    dependencies = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/resources/activity-feed/src"
    )
    if not node or not dependencies or not source.is_dir():
        pytest.skip("Node and Zod are required to compare the activity schemas")
    cases = [
        ("create", {}),
        (
            "create",
            {
                "action": False,
                "resourceType": "article",
                "resourceId": "p",
                "metadata": [],
            },
        ),
        ("create", {"action": "x" * 256, "resourceType": "", "resourceId": "x"}),
        ("seen", {}),
        ("seen", {"upToId": ""}),
    ]
    run = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { pathToFileURL } from 'node:url';
        const base = process.argv[1];
        const parentURL = pathToFileURL(process.argv[2] + '/package.json').href;
        registerHooks({ resolve(specifier, context, next) {
          return specifier === 'zod' ? next(specifier, { ...context, parentURL }) : next(specifier, context);
        } });
        const schemas = await import(base + '/validation.ts');
        const { routes } = await import(base + '/routes.ts');
        const errors = JSON.parse(readFileSync(0, 'utf8')).map(([kind, payload]) => {
          const schema = kind === 'create' ? schemas.createActivitySchema : schemas.markSeenSchema;
          const parsed = schema.safeParse(payload);
          return parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join(', ');
        });
        console.log(JSON.stringify({ errors, routes: routes.map(r => [r.method.toUpperCase(), r.path]) }));
        """,
            source.as_uri(),
            dependencies,
        ],
        input=json.dumps(cases),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env={},
    )
    expected = json.loads(run.stdout)
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, ACTIVITY_FEED])
    with TestClient(app) as client:
        account = client.post(
            "/api/users",
            json={"username": "activity-fixture", "password": "valid-password"},
        )
        assert account.status_code == 201
        auth = {"Authorization": account.headers["authorization"]}
        creation = "/api/activities"
        result = []
        for kind, payload in cases:
            route = creation if kind == "create" else f"{creation}/seen"
            response = client.post(route, headers=auth, json=payload)
            assert response.status_code == 400
            result.append(response.json()["error"])
        assert result == expected["errors"]
    feed = bonds.require("activity-feed", as_type=ActivityFeed)
    router = ActivityFeedRoutes(feed, app.state.sessions).router()
    assert sorted(
        (
            method,
            route.path.replace("{resourceType}", ":resourceType").replace(
                "{resourceId}", ":resourceId"
            ),
        )
        for route in router.routes
        for method in route.methods
    ) == sorted(map(tuple, expected["routes"]))
