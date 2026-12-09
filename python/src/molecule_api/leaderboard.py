"""Competition ranking and persistent, scoped leaderboard events."""

import json
import math
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Literal, NotRequired, TypedDict
from uuid import uuid4

from molecule_api.database import DataStore

type WindowKind = Literal["daily", "weekly", "monthly", "all-time"]
type Aggregation = Literal["sum", "max", "count", "latest"]
type TieBreak = Literal["none", "earliest", "user_id"]


class CustomWindow(TypedDict):
    start: datetime
    end: datetime


type LeaderboardWindow = WindowKind | CustomWindow


class ResolvedWindow(TypedDict):
    start: datetime | None
    end: datetime | None


class LeaderboardOptions(TypedDict):
    metric: str
    window: LeaderboardWindow
    limit: NotRequired[int]
    offset: NotRequired[int]
    scopeKey: NotRequired[str]
    tieBreak: NotRequired[TieBreak]
    now: NotRequired[datetime]


class LeaderboardEvent(TypedDict):
    user_id: str
    value: float
    when: datetime
    scopeKey: NotRequired[str]


class LeaderboardEntry(TypedDict):
    user_id: str
    rank: int
    score: float
    tied: NotRequired[bool]


class ComputeInput(TypedDict):
    events: list[LeaderboardEvent]
    options: LeaderboardOptions
    aggregation: NotRequired[Aggregation]


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def resolve_window(
    window: LeaderboardWindow, now: datetime | None = None
) -> ResolvedWindow:
    if isinstance(window, dict):
        start, end = window.get("start"), window.get("end")
        if not isinstance(start, datetime):
            raise TypeError("CustomWindow.start must be a valid datetime")
        if not isinstance(end, datetime):
            raise TypeError("CustomWindow.end must be a valid datetime")
        if _utc(end) <= _utc(start):
            raise ValueError("CustomWindow.end must be strictly after start")
        return {"start": start, "end": end}
    start = _utc(now or datetime.now(UTC)).replace(
        hour=0, minute=0, second=0, microsecond=0
    )
    match window:
        case "all-time":
            return {"start": None, "end": None}
        case "daily":
            end = start + timedelta(days=1)
        case "weekly":
            start -= timedelta(days=start.weekday())
            end = start + timedelta(days=7)
        case "monthly":
            start = start.replace(day=1)
            end = (start + timedelta(days=32)).replace(day=1)
        case _:
            raise ValueError(f"Unknown window: {window}")
    return {"start": start, "end": end}


def is_in_window(when: datetime, resolved: ResolvedWindow) -> bool:
    when = _utc(when)
    start, end = resolved["start"], resolved["end"]
    return (start is None or when >= _utc(start)) and (end is None or when < _utc(end))


def _score(events: list[LeaderboardEvent], aggregation: Aggregation) -> float:
    match aggregation:
        case "count":
            return len(events)
        case "max":
            return max(event["value"] for event in events)
        case "latest":
            # Match the last supplied event when several share the latest timestamp.
            return max(reversed(events), key=lambda event: _utc(event["when"]))["value"]
        case _:
            score = 0.0
            for event in events:
                score += event["value"]
            return score


def compute_leaderboard(inputs: ComputeInput) -> list[LeaderboardEntry]:
    options = inputs["options"]
    resolved = resolve_window(options["window"], options.get("now"))
    buckets: dict[str, list[LeaderboardEvent]] = {}
    scope = options.get("scopeKey")
    for event in inputs["events"]:
        if event.get("scopeKey") == scope and is_in_window(event["when"], resolved):
            buckets.setdefault(event["user_id"], []).append(event)
    aggregation = inputs.get("aggregation", "sum")
    scores = {user: _score(events, aggregation) for user, events in buckets.items()}
    users = list(buckets)
    tie_break = options.get("tieBreak", "none")
    if tie_break == "earliest":
        users.sort(key=lambda user: min(_utc(event["when"]) for event in buckets[user]))
    elif tie_break == "user_id":
        users.sort(key=lambda user: user.encode("utf-16-be", errors="surrogatepass"))
    users.sort(key=scores.__getitem__, reverse=True)
    counts = Counter(scores.values())
    ranks: list[LeaderboardEntry] = []
    last_score, rank = None, 0
    for index, user in enumerate(users, start=1):
        score = scores[user]
        if score != last_score:
            last_score, rank = score, index
        entry: LeaderboardEntry = {"user_id": user, "rank": rank, "score": score}
        if counts[score] > 1:
            entry["tied"] = True
        ranks.append(entry)
    offset = max(0, options.get("offset", 0))
    limit = options.get("limit")
    if limit is not None and (
        type(limit) not in (int, float)
        or not math.isfinite(limit)
        or limit != int(limit)
        or limit < 0
    ):
        raise ValueError(f"limit must be a non-negative integer, got {limit}")
    if offset == math.inf:
        return []
    first = int(offset)
    return ranks[first:] if limit is None else ranks[first : first + int(limit)]


class Leaderboard:
    """Read and maintain leaderboards on the application's bonded database."""

    def __init__(self, store: DataStore) -> None:
        self._store = store

    async def record_metric(
        self,
        user_id: str,
        metric: str,
        value: float,
        when: datetime | None = None,
        scope_key: str | None = None,
    ) -> None:
        if isinstance(value, bool) or not math.isfinite(value):
            raise ValueError(f"recordMetric value must be finite, got {value}")
        await self._store.create(
            "leaderboard_events",
            {
                "id": str(uuid4()),
                "user_id": user_id,
                "metric": metric,
                "value": value,
                "occurred_at": _utc(when or datetime.now(UTC)),
                "scope_key": scope_key,
            },
        )

    async def get_leaderboard(
        self, options: LeaderboardOptions, aggregation: Aggregation = "sum"
    ) -> list[LeaderboardEntry]:
        options = options.copy()
        options.setdefault("now", datetime.now(UTC))
        window = resolve_window(options["window"], options["now"])
        start, end = window["start"], window["end"]
        rows = await self._store.find_many(
            "leaderboard_events",
            limit=None,
            metric=options["metric"],
            scope_key=options.get("scopeKey"),
            at_or_after={"occurred_at": _utc(start)} if start is not None else None,
            before={"occurred_at": _utc(end)} if end is not None else None,
        )
        events: list[LeaderboardEvent] = []
        for row in rows:
            when = row["occurred_at"]
            event: LeaderboardEvent = {
                "user_id": row["user_id"],
                "value": row["value"],
                "when": datetime.fromisoformat(when) if isinstance(when, str) else when,
            }
            if row["scope_key"] is not None:
                event["scopeKey"] = row["scope_key"]
            events.append(event)
        return compute_leaderboard(
            {"events": events, "options": options, "aggregation": aggregation}
        )

    async def rollup_leaderboard(
        self, options: LeaderboardOptions, aggregation: Aggregation = "sum"
    ) -> list[LeaderboardEntry]:
        full = options.copy()
        full.pop("limit", None)
        full.pop("offset", None)
        full.setdefault("now", datetime.now(UTC))
        resolved = resolve_window(full["window"], full["now"])
        window = full["window"]
        window_start = _utc(resolved["start"] or datetime.fromtimestamp(0, UTC))
        fields = {
            "metric": full["metric"],
            "window_kind": window if isinstance(window, str) else "custom",
            "window_start": window_start,
            "scope_key": full.get("scopeKey"),
        }
        # Serialize replacements for one board even when its rollup has no rows yet.
        async with self._store.transaction():
            await self._store.lock_key("leaderboard:" + json.dumps(fields, default=str))
            ranked = await self.get_leaderboard(full, aggregation)
            await self._store.delete("leaderboard_rollups", **fields)
            for entry in ranked:
                await self._store.create(
                    "leaderboard_rollups",
                    {
                        **fields,
                        "id": str(uuid4()),
                        "window_end": _utc(
                            resolved["end"] or datetime.max.replace(tzinfo=UTC)
                        ),
                        "user_id": entry["user_id"],
                        "score": entry["score"],
                        "rank": entry["rank"],
                    },
                )
        return ranked

    async def delete_events(self, metric: str, scope_key: str | None = None) -> None:
        filters = {} if scope_key is None else {"scope_key": scope_key}
        await self._store.delete("leaderboard_events", metric=metric, **filters)
