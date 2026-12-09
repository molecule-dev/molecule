"""Reputation scores, append-only events, and idempotent badge awards."""

from collections.abc import Sequence
from datetime import UTC, datetime
from typing import NotRequired, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Response

from molecule_api.config import parse_config_json
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, resource_operation
from molecule_api.session import resource_id

DEFAULT_LEVEL_THRESHOLDS = (0, 100, 500, 1000, 5000)
_EPOCH = datetime.fromtimestamp(0, UTC)
_INT32_MIN, _INT32_MAX = -(2**31), 2**31 - 1


class ReputationEventSource(TypedDict):
    sourceId: NotRequired[str]
    metadata: NotRequired[dict[str, object]]


class ReputationScore(TypedDict):
    userId: str
    score: int
    level: int
    updatedAt: datetime | None


class ReputationEvent(TypedDict):
    id: str
    userId: str
    kind: str
    delta: int
    sourceId: str | None
    metadata: object
    createdAt: datetime | None


class Badge(TypedDict):
    id: str
    userId: str
    kind: str
    awardedAt: datetime | None


def compute_level(
    score: float,
    thresholds: Sequence[float] = DEFAULT_LEVEL_THRESHOLDS,
) -> int:
    level = 0
    for index, threshold in enumerate(thresholds):
        if not score >= threshold:
            break
        level = index
    return level


def _timestamp(date: object) -> datetime | None:
    if isinstance(date, str):
        try:
            date = datetime.fromisoformat(date)
        except ValueError:
            return None
    if not isinstance(date, datetime):
        return None
    return date.replace(tzinfo=date.tzinfo or UTC).astimezone(UTC)


def _score(row: Row) -> ReputationScore:
    return {
        "userId": row["userId"],
        "score": row["score"],
        "level": row["level"],
        "updatedAt": _timestamp(row["updatedAt"]),
    }


def _event(row: Row) -> ReputationEvent:
    metadata = row["metadata"]
    if isinstance(metadata, str):
        try:
            metadata = parse_config_json(metadata)
        except (ValueError, RecursionError):
            pass
    return {
        "id": row["id"],
        "userId": row["userId"],
        "kind": row["kind"],
        "delta": row["delta"],
        "sourceId": row["sourceId"],
        "metadata": metadata,
        "createdAt": _timestamp(row["createdAt"]),
    }


def _badge(row: Row) -> Badge:
    return {
        "id": row["id"],
        "userId": row["userId"],
        "kind": row["kind"],
        "awardedAt": _timestamp(row["awardedAt"]),
    }


class Reputation:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def record_event(
        self,
        user_id: str,
        kind: str,
        delta: int,
        source: ReputationEventSource | None = None,
    ) -> ReputationScore:
        if type(delta) is not int or not _INT32_MIN <= delta <= _INT32_MAX:
            raise ValueError(
                "A reputation event delta must fit a signed 32-bit integer"
            )
        if len(kind) > 64:
            raise ValueError("A reputation event kind must be at most 64 characters")
        source = source or {}
        async with self.store.transaction():
            await self.store.lock_key("molecule-reputation:" + user_id)
            now = datetime.now(UTC)
            await self.store.create(
                "reputation_events",
                {
                    "id": str(uuid4()),
                    "userId": user_id,
                    "kind": kind,
                    "delta": delta,
                    "sourceId": source.get("sourceId"),
                    "metadata": source.get("metadata"),
                    "createdAt": now,
                },
            )
            existing = await self.store.find_one("reputation_scores", userId=user_id)
            score = (existing["score"] if existing else 0) + delta
            if not _INT32_MIN <= score <= _INT32_MAX:
                raise OverflowError(
                    "Reputation score exceeds the supported signed 32-bit range"
                )
            data = {"score": score, "level": compute_level(score), "updatedAt": now}
            row: Row | None
            if existing is None:
                row = await self.store.create(
                    "reputation_scores", {"userId": user_id, **data}
                )
            else:
                row = await self.store.update("reputation_scores", data, userId=user_id)
            if row is None:
                raise RuntimeError(
                    "The reputation score disappeared while recording an event"
                )
            return _score(row)

    async def get_score(self, user_id: str) -> ReputationScore:
        result = await self.store.find_one("reputation_scores", userId=user_id)
        return (
            _score(result)
            if result
            else {
                "userId": user_id,
                "score": 0,
                "level": 0,
                "updatedAt": _EPOCH,
            }
        )

    async def get_events(self, user_id: str, limit: int = 50) -> list[ReputationEvent]:
        rows = await self.store.find_many(
            "reputation_events",
            userId=user_id,
            order_by=(("createdAt", True), "id"),
            limit=max(0, limit),
        )
        return [_event(row) for row in rows]

    async def award_badge(self, user_id: str, kind: str) -> Badge:
        if len(kind) > 64:
            raise ValueError("A badge kind must be at most 64 characters")
        badge = await self.store.create(
            "badges",
            {
                "id": str(uuid4()),
                "userId": user_id,
                "kind": kind,
                "awardedAt": datetime.now(UTC),
            },
            unique=("userId", "kind"),
        )
        return _badge(badge)

    async def list_badges(self, user_id: str) -> list[Badge]:
        rows = await self.store.find_many(
            "badges",
            userId=user_id,
            order_by=(("awardedAt", True), "id"),
            limit=None,
        )
        return [_badge(row) for row in rows]

    async def revoke_badge(self, user_id: str, kind: str) -> bool:
        return bool(await self.store.delete("badges", userId=user_id, kind=kind))


def _user(value: str) -> str:
    user_id = resource_id(value)
    if user_id is None:
        raise ApiError(400, "reputation.error.missingUserId", "userId is required")
    return user_id


class ReputationRoutes:
    def __init__(self, reputation: Reputation) -> None:
        self.reputation = reputation

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/users/{id}")
        router.add_api_route("/reputation", self.score, methods=["GET"])
        router.add_api_route("/badges", self.badges, methods=["GET"])
        return router

    async def score(self, id: str) -> Response:
        user = _user(id)
        with resource_operation(
            "reputation.error.readFailed", "Failed to read reputation"
        ):
            score = await self.reputation.get_score(user)
        return json_response(score)

    async def badges(self, id: str) -> Response:
        user = _user(id)
        with resource_operation(
            "reputation.error.badgesFailed", "Failed to list badges"
        ):
            badges = await self.reputation.list_badges(user)
        return json_response(badges)
