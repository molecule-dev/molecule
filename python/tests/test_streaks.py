"""Compare streak transitions with TypeScript and exercise the server policy boundary."""

import asyncio
import json
import secrets
import shutil
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.encoders import jsonable_encoder
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.streaks import (
    StreakConfig,
    StreakConfigRegistry,
    Streaks,
    compute_update,
    initial_state,
)
from molecule_api.server import STREAK, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def test_streak_transitions_match_typescript():
    node = shutil.which("node")
    reference = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/streak/src/engine.ts"
    )
    if node is None or not reference.is_file():
        pytest.skip("Node and the original TypeScript streak engine are required")
    start = datetime(2026, 12, 1, tzinfo=UTC)
    deltas = [0, -1, 1, 12, 24, 48, 72, 73, 86, 110, 300]
    config = StreakConfig("lesson", reset_after_hours=12, freezes_per_period=2)
    previous = initial_state("user", "lesson", start)
    states = []
    for hours in deltas:
        update = compute_update(previous, config, start + timedelta(hours=hours))
        states.append(
            jsonable_encoder(
                update,
                custom_encoder={
                    datetime: lambda time: time.isoformat(
                        timespec="milliseconds"
                    ).replace("+00:00", "Z")
                },
            )
        )
        previous = update["state"]
    script = """
      const { initialState, computeStreakUpdate } = await import(process.argv[1]);
      const start = new Date("2026-12-01T00:00:00.000Z");
      const config = { activity_kind: "lesson", reset_after_hours: 12, freezes_per_period: 2 };
      let previous = initialState("user", "lesson", start);
      const results = JSON.parse(process.argv[2]).map((hours) => {
        const when = new Date(start.getTime() + hours * 3600000);
        const update = computeStreakUpdate({ previous, config, when });
        previous = update.state;
        return update;
      });
      console.log(JSON.stringify(results));
    """
    output = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            reference.as_uri(),
            json.dumps(deltas),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert states == json.loads(output.stdout)


async def test_concurrent_streak_counts_and_freezes_on_database_bonds(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [STREAK])
    streaks = bonds.require("streak", as_type=Streaks)
    config, user = StreakConfig("lesson", freezes_per_period=2), str(uuid4())
    start = datetime(2026, 12, 1, tzinfo=UTC)
    async with app.router.lifespan_context(app):
        first = await asyncio.gather(
            *(streaks.record(user, config, start) for _ in range(8))
        )
        assert all(result["state"]["current_streak"] == 1 for result in first)
        continued = await streaks.record(user, config, start + timedelta(hours=25))
        assert continued["state"]["current_streak"] == 2
        aged = await streaks.record(user, config, start - timedelta(days=3))
        assert aged["state"] == continued["state"]
        applied = await asyncio.gather(
            *(streaks.freeze(user, config) for _ in range(6))
        )
        assert sum(result["freezeConsumed"] for result in applied) == 2
        assert (await streaks.get(user, "lesson"))["freezes_used"] == 2
        assert not await streaks.audit(user, config, start + timedelta(hours=72))
        assert await streaks.audit(user, config, start + timedelta(hours=73))
        state = await streaks.get(user, "lesson")
        assert (
            state["current_streak"],
            state["longest_streak"],
            state["freezes_used"],
        ) == (0, 2, 0)


def test_streak_http_uses_the_server_clock_and_resolver(resource_database):
    bonds = _bonds(resource_database)
    config = StreakConfigRegistry()
    bonds.bond("streak-config", config)
    with TestClient(create_app(bonds, [USER, STREAK])) as client:
        users = []
        for name in ("streak-owner", "streak-other"):
            signed = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert signed.status_code == 201
            users.append({"Authorization": signed.headers["authorization"]})
        user, other = users
        client.cookies.clear()
        url = "/api/streaks/lesson"
        assert client.get(url).status_code == 401
        assert client.get(url, headers=user).json()["current_streak"] == 0
        requested = {
            "reset_after_hours": 0,
            "freezes_per_period": 500,
            "when": "2099-01-01T00:00:00Z",
        }
        first = client.post(url, headers=user, json=requested).json()
        assert first["state"]["current_streak"] == 1
        assert not first["state"]["last_activity_date"].startswith("2099")
        assert (
            client.post(url, headers=user, json=requested).json()["state"][
                "current_streak"
            ]
            == 1
        )
        assert (
            client.post(url + "/freeze", headers=user, json=requested).json()[
                "freezeConsumed"
            ]
            is False
        )
        assert client.get(url, headers=other).json()["current_streak"] == 0
        user_id = first["state"]["user_id"]
        config.set_resolver(
            lambda context: {"freezes_per_period": int(context.user_id == user_id)}
        )
        assert (
            client.post(url + "/freeze", headers=user).json()["freezeConsumed"] is True
        )
        assert (
            client.post(url + "/freeze", headers=user).json()["freezeConsumed"] is False
        )

        async def unavailable(_context):
            raise RuntimeError("Plan unavailable")

        config.set_resolver(unavailable)
        assert (
            client.post(url + "/freeze", headers=user).json()["freezeConsumed"] is False
        )
