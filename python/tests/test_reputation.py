"""Verify score transitions, event history, and public badge visibility."""

import asyncio
import json
import shutil
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.resources.reputation import Reputation, compute_level
from molecule_api.server import REPUTATION, create_app


def _app(database):
    bonds = BondRegistry()
    bonds.bond("database", database)
    return create_app(bonds, [REPUTATION]), bonds.require(
        "reputation", as_type=Reputation
    )


def test_level_thresholds_match_typescript(tmp_path):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/resources/reputation/src"
    )
    if node is None or not (source / "engine.ts").is_file():
        pytest.skip("Node and the original TypeScript reputation engine are required")
    evaluator = tmp_path / "engine.ts"
    evaluator.write_text(
        (source / "engine.ts").read_text().replace("'./types.js'", "'./types.ts'")
    )
    shutil.copyfile(source / "types.ts", tmp_path / "types.ts")
    cases = [-5, 0, 35, 99, 100, 499, 500, 1000, 5000, 10000]
    script = """
      const { computeLevel } = await import(process.argv[1]);
      const cases = JSON.parse(process.argv[2]);
      console.log(JSON.stringify(cases.map((score) => [
        computeLevel(score), computeLevel(score, [0, 5, 20]), computeLevel(score, []),
      ])));
    """
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            evaluator.as_uri(),
            json.dumps(cases),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert [
        [
            compute_level(score),
            compute_level(score, (0, 5, 20)),
            compute_level(score, ()),
        ]
        for score in cases
    ] == json.loads(result.stdout)


async def test_reputation_score_and_event_update_are_atomic(resource_database):
    app, reputation = _app(resource_database)
    user = str(uuid4())
    async with app.router.lifespan_context(app):
        assert (await reputation.get_score(user))["score"] == 0
        outputs = await asyncio.gather(
            *(
                reputation.record_event(
                    user,
                    "accepted",
                    35,
                    {
                        "sourceId": str(i),
                        "metadata": {"position": i, "flag": False},
                    },
                )
                for i in range(16)
            )
        )
        assert sorted(result["score"] for result in outputs) == list(range(35, 561, 35))
        assert (await reputation.get_score(user))["level"] == 2
        events = await reputation.get_events(user)
        assert len(events) == 16
        assert sum(event["delta"] for event in events) == 560
        assert {event["sourceId"]: event["metadata"] for event in events} == {
            str(i): {"position": i, "flag": False} for i in range(16)
        }
        assert len(await reputation.get_events(user, 3)) == 3
        assert (await reputation.record_event(user, "reversal", -61))["level"] == 1
        with pytest.raises(OverflowError, match="32-bit"):
            await reputation.record_event(user, "unrepresentable", 2**31 - 1)
        assert len(await reputation.get_events(user)) == 17
        assert (await reputation.get_score(user))["score"] == 499

        issued = await asyncio.gather(
            *(reputation.award_badge(user, "teacher") for _ in range(8))
        )
        assert issued == [issued[0]] * 8
        assert await reputation.list_badges(user) == [issued[0]]
        assert await reputation.revoke_badge(user, "teacher")
        assert not await reputation.revoke_badge(user, "teacher")


def test_public_reputation_and_badges_do_not_offer_write_routes(
    resource_database, monkeypatch
):
    app, reputation = _app(resource_database)
    user, unknown = str(uuid4()), str(uuid4())
    with TestClient(app) as client:
        assert client.get(f"/api/users/{unknown}/reputation").json() == {
            "userId": unknown,
            "score": 0,
            "level": 0,
            "updatedAt": "1970-01-01T00:00:00.000Z",
        }
        assert client.get(f"/api/users/{unknown}/badges").json() == []
        client.portal.call(reputation.record_event, user, "helpful", 120)
        client.portal.call(reputation.award_badge, user, "helpful-answer")
        result = client.get(f"/api/users/{user}/reputation")
        assert result.status_code == 200 and result.json()["score"] == 120
        assert result.json()["level"] == 1
        badges = client.get(f"/api/users/{user}/badges").json()
        assert len(badges) == 1 and badges[0]["kind"] == "helpful-answer"
        assert (
            client.post(
                f"/api/users/{user}/reputation", json={"delta": 200}
            ).status_code
            == 405
        )
        assert client.get("/api/users/invalid/badges").status_code == 400

        async def unavailable(_user):
            raise RuntimeError("internal fixture diagnostic")

        monkeypatch.setattr(reputation, "get_score", unavailable)
        monkeypatch.setattr(reputation, "list_badges", unavailable)
        failed_score = client.get(f"/api/users/{user}/reputation")
        failed_badges = client.get(f"/api/users/{user}/badges")
        assert failed_score.status_code == failed_badges.status_code == 500
        assert failed_score.json() == {
            "error": "Failed to read reputation",
            "errorKey": "reputation.error.readFailed",
        }
        assert failed_badges.json() == {
            "error": "Failed to list badges",
            "errorKey": "reputation.error.badgesFailed",
        }
