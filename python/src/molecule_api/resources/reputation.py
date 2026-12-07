"""Reputation scores, append-only events, and idempotent badge awards."""

import json
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import NotRequired, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Response

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.session import resource_id

DEFAULT_LEVEL_THRESHOLDS = (0, 100, 500, 1000, 5000)
_EPOCH = datetime.fromtimestamp(0, UTC)
_INT32_MIN, _INT32_MAX = -(2**31), 2**31 - 1


class ReputationEventSource(TypedDict):
    sourceId: NotRequired[str]
    metadata: NotRequired[dict[str, object]]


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


def _timestamp(row: Row, field: str) -> Row:
    date = row[field]
    return (
        {**row, field: datetime.fromisoformat(date)} if isinstance(date, str) else row
    )


class Reputation:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def record_event(
        self,
        user_id: str,
        kind: str,
        delta: int,
        source: ReputationEventSource | None = None,
    ) -> Row:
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
            return _timestamp(row, "updatedAt")

    async def get_score(self, user_id: str) -> Row:
        result = await self.store.find_one("reputation_scores", userId=user_id)
        return (
            _timestamp(result, "updatedAt")
            if result
            else {
                "userId": user_id,
                "score": 0,
                "level": 0,
                "updatedAt": _EPOCH,
            }
        )

    async def get_events(self, user_id: str, limit: int = 50) -> list[Row]:
        rows = await self.store.find_many(
            "reputation_events",
            userId=user_id,
            order_by=(("createdAt", True), "id"),
            limit=max(0, limit),
        )
        events = []
        for row in rows:
            event = _timestamp(row, "createdAt")
            if isinstance(event["metadata"], str):
                event = {**event, "metadata": json.loads(event["metadata"])}
            events.append(event)
        return events

    async def award_badge(self, user_id: str, kind: str) -> Row:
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
        return _timestamp(badge, "awardedAt")

    async def list_badges(self, user_id: str) -> list[Row]:
        rows = await self.store.find_many(
            "badges",
            userId=user_id,
            order_by=(("awardedAt", True), "id"),
            limit=None,
        )
        return [_timestamp(row, "awardedAt") for row in rows]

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
        return json_response(await self.reputation.get_score(_user(id)))

    async def badges(self, id: str) -> Response:
        return json_response(await self.reputation.list_badges(_user(id)))
