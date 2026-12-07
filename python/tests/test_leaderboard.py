"""Exercise leaderboard ranking and transactional replacement on both databases."""

import asyncio
import json
import os
import subprocess
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore
from molecule_api.leaderboard import (
    ComputeInput,
    Leaderboard,
    LeaderboardOptions,
    compute_leaderboard,
    is_in_window,
    resolve_window,
)
from molecule_api.server import LEADERBOARD, create_app

NOW = datetime(2026, 12, 6, 15, 30, tzinfo=UTC)


def test_rank_windows_ties_aggregations_and_paging():
    assert resolve_window("monthly", NOW) == {
        "start": datetime(2026, 12, 1, tzinfo=UTC),
        "end": datetime(2027, 1, 1, tzinfo=UTC),
    }
    start = datetime(2026, 11, 30, tzinfo=UTC)
    end = datetime(2026, 12, 7, tzinfo=UTC)
    assert resolve_window("weekly", NOW.astimezone(timezone(timedelta(hours=12)))) == {
        "start": start,
        "end": end,
    }
    assert is_in_window(start, resolve_window("weekly", NOW))
    assert not is_in_window(end, resolve_window("weekly", NOW))
    with pytest.raises(ValueError, match="strictly after"):
        resolve_window({"start": end, "end": start})
    inputs: ComputeInput = {
        "options": {
            "metric": "xp",
            "window": "weekly",
            "now": NOW,
            "tieBreak": "earliest",
        },
        "events": [
            {"user_id": "top", "value": 24, "when": NOW},
            {"user_id": "a", "value": 2, "when": start + timedelta(hours=1)},
            {"user_id": "a", "value": 4, "when": NOW},
            {"user_id": "b", "value": 6, "when": start},
            {"user_id": "last", "value": -10, "when": NOW},
            {"user_id": "outside", "value": 100, "when": end},
            {"user_id": "other", "value": 100, "when": NOW, "scopeKey": "room"},
        ],
    }
    assert compute_leaderboard(inputs) == [
        {"user_id": "top", "rank": 1, "score": 24},
        {"user_id": "b", "rank": 2, "score": 6, "tied": True},
        {"user_id": "a", "rank": 2, "score": 6, "tied": True},
        {"user_id": "last", "rank": 4, "score": -10},
    ]
    inputs["options"].update(tieBreak="user_id", offset=1, limit=1)
    assert compute_leaderboard(inputs) == [
        {"user_id": "a", "rank": 2, "score": 6, "tied": True}
    ]
    inputs["options"].update(offset=0, limit=1)
    inputs["aggregation"] = "count"
    assert compute_leaderboard(inputs) == [{"user_id": "a", "rank": 1, "score": 2}]
    inputs["options"]["limit"] = 4
    inputs["events"].append({"user_id": "a", "value": 1, "when": NOW})
    inputs["aggregation"] = "latest"
    assert compute_leaderboard(inputs)[2]["score"] == 1
    inputs["aggregation"] = "max"
    assert compute_leaderboard(inputs)[2]["score"] == 4
    inputs["options"]["limit"] = -1
    with pytest.raises(ValueError, match="non-negative integer"):
        compute_leaderboard(inputs)


def test_leaderboard_matches_pinned_node_engine():
    oracle_root = os.environ.get("MOLECULE_TEST_LEADERBOARD_JS_DIR")
    if oracle_root is None:
        pytest.skip("The pinned Node leaderboard oracle is unavailable")
    package = Path(oracle_root) / "node_modules/@molecule/api-leaderboard"
    assert json.loads((package / "package.json").read_text())["version"] == "1.0.5"
    early = datetime(2026, 12, 1, tzinfo=UTC)
    late = datetime(2027, 1, 1, tzinfo=UTC)
    events = [
        {"user_id": "😀", "value": 5, "when": early},
        {"user_id": "\uf900", "value": 5, "when": early},
        {"user_id": "same", "value": 6, "when": NOW},
        {"user_id": "same", "value": -1, "when": NOW},
        {"user_id": "outside", "value": 400, "when": late},
        {"user_id": "scope", "value": 60, "when": NOW, "scopeKey": ""},
    ]
    cases = [
        {
            "events": events,
            "aggregation": aggregation,
            "options": {
                "metric": "fixture",
                "window": window,
                "now": NOW,
                "tieBreak": tie_break,
                **page,
            },
        }
        for aggregation in ("sum", "count", "max", "latest")
        for window in (
            "daily",
            "weekly",
            "monthly",
            "all-time",
            {"start": early, "end": late},
        )
        for tie_break in ("none", "earliest", "user_id")
        for page in ({}, {"limit": 2.0, "offset": 1.5}, {"limit": 0}, {"scopeKey": ""})
    ]
    script = """
import {readFileSync} from 'node:fs';
const {computeLeaderboard} = await import(process.argv[1]);
const cases = JSON.parse(readFileSync(0, 'utf8'));
for (const {options, events} of cases) {
  options.now = new Date(options.now);
  if (typeof options.window === 'object') {
    options.window.start = new Date(options.window.start);
    options.window.end = new Date(options.window.end);
  }
  for (const event of events) event.when = new Date(event.when);
}
process.stdout.write(JSON.stringify(cases.map(computeLeaderboard)));
"""
    node = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            script,
            (package / "dist/engine.js").as_uri(),
        ],
        input=json.dumps(cases, default=datetime.isoformat),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    assert [compute_leaderboard(case) for case in cases] == json.loads(node.stdout)


async def test_persistent_scope_and_idempotent_concurrent_rollup(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    app = create_app(bonds, [LEADERBOARD])
    board = bonds.require("leaderboard", as_type=Leaderboard)
    store = DataStore(resource_database)
    a, b, c = (str(uuid4()) for _ in range(3))
    metric = "fixture-" + str(uuid4())
    options: LeaderboardOptions = {
        "metric": metric,
        "window": "daily",
        "now": NOW,
        "limit": 1,
    }
    async with app.router.lifespan_context(app):
        day_start = NOW.replace(hour=0, minute=0)
        await board.record_metric(a, metric, 5, day_start)
        await board.record_metric(b, metric, 2, NOW)
        await board.record_metric(b, metric, 10, NOW, "room")
        await board.record_metric(c, metric, 100, NOW + timedelta(days=1))
        await board.record_metric(c, "other", 100, NOW)
        with pytest.raises(ValueError, match="must be finite"):
            await board.record_metric(a, metric, float("inf"))
        assert await board.get_leaderboard(options) == [
            {"user_id": a, "rank": 1, "score": 5}
        ]
        scoped = {**options, "scopeKey": "room"}
        assert await board.get_leaderboard(scoped) == [
            {"user_id": b, "rank": 1, "score": 10}
        ]
        concurrent = await asyncio.gather(
            *(board.rollup_leaderboard(options) for _ in range(5))
        )
        assert all(
            len(entries) == 2 and entries == concurrent[0] for entries in concurrent
        )
        saved = await store.find_many(
            "leaderboard_rollups", metric=metric, order_by="rank"
        )
        assert [(row["user_id"], row["rank"]) for row in saved] == [(a, 1), (b, 2)]
        assert (
            len(await board.rollup_leaderboard({**options, "window": "all-time"})) == 3
        )

        await board.record_metric(b, metric, 10, NOW)
        assert (await board.rollup_leaderboard(options))[0]["user_id"] == b
        daily = await store.find_many(
            "leaderboard_rollups", metric=metric, window_kind="daily"
        )
        assert sorted((row["rank"], row["user_id"]) for row in daily) == [
            (1, b),
            (2, a),
        ]
        await board.delete_events(metric, "room")
        assert await board.get_leaderboard(scoped) == []
        assert await board.get_leaderboard(options)
        await board.delete_events(metric)
        assert await board.rollup_leaderboard(options) == []
        assert (
            await store.count("leaderboard_rollups", metric=metric, window_kind="daily")
            == 0
        )
