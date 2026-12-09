"""Server-authoritative activity streaks and freeze accounting."""

import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from inspect import isawaitable
from math import isfinite
from typing import NotRequired, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Request, Response

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, resource_operation
from molecule_api.session import Sessions

logger = logging.getLogger(__name__)
_TABLE = "streaks"


@dataclass(frozen=True)
class StreakConfig:
    activity_kind: str
    reset_after_hours: float = 24
    freezes_per_period: int = 0


class StreakState(TypedDict):
    user_id: str
    activity_kind: str
    current_streak: int
    longest_streak: int
    last_activity_date: datetime | None
    freezes_used: int


class StreakUpdate(TypedDict):
    state: StreakState
    freezeConsumed: bool
    reset: bool


class Overrides(TypedDict):
    reset_after_hours: NotRequired[float]
    freezes_per_period: NotRequired[int]


@dataclass(frozen=True)
class StreakConfigContext:
    activity_kind: str
    user_id: str


type StreakConfigResolver = Callable[
    [StreakConfigContext], Overrides | Awaitable[Overrides]
]


class StreakConfigRegistry:
    def __init__(self) -> None:
        self._resolver: StreakConfigResolver | None = None

    def set_resolver(self, resolver: StreakConfigResolver) -> None:
        self._resolver = resolver

    def get_resolver(self) -> StreakConfigResolver | None:
        return self._resolver

    def clear_resolver(self) -> bool:
        existed = self._resolver is not None
        self._resolver = None
        return existed

    async def resolve(self, activity_kind: str, user_id: str) -> StreakConfig:
        if self._resolver is not None:
            try:
                result = self._resolver(StreakConfigContext(activity_kind, user_id))
                overrides = await result if isawaitable(result) else result
                hours = overrides.get("reset_after_hours")
                freezes = overrides.get("freezes_per_period")
                return StreakConfig(
                    activity_kind,
                    hours
                    if type(hours) in {float, int} and isfinite(hours) and hours > 0
                    else 24,
                    freezes if type(freezes) is int and freezes >= 0 else 0,
                )
            except Exception:  # noqa: BLE001 - configuration failures fall back to platform defaults
                logger.warning("Streak configuration resolver failed")
        return StreakConfig(activity_kind)


def initial_state(
    user_id: str, activity_kind: str, when: datetime | None = None
) -> StreakState:
    count = int(when is not None)
    return {
        "user_id": user_id,
        "activity_kind": activity_kind,
        "current_streak": count,
        "longest_streak": count,
        "last_activity_date": when,
        "freezes_used": 0,
    }


def _instant(value: datetime) -> datetime:
    """Interpret old SQLite timestamps in UTC and compare at Date precision."""
    return value.replace(
        tzinfo=value.tzinfo or UTC, microsecond=(value.microsecond // 1000) * 1000
    ).astimezone(UTC)


def compute_update(
    previous: StreakState | None, config: StreakConfig, when: datetime
) -> StreakUpdate:
    if previous is None:
        return {
            "state": initial_state("", config.activity_kind, when),
            "freezeConsumed": False,
            "reset": False,
        }
    last = previous["last_activity_date"]
    if last is None:
        return {
            "state": initial_state(previous["user_id"], config.activity_kind, when),
            "freezeConsumed": False,
            "reset": False,
        }
    window = config.reset_after_hours * 3600
    elapsed = (_instant(when) - _instant(last)).total_seconds()
    state = previous.copy()
    freeze = reset = False
    if elapsed >= 0:
        state["last_activity_date"] = when
    if elapsed >= 0 and elapsed >= window:
        missed_window = elapsed >= window * 2
        freeze = missed_window and previous["freezes_used"] < config.freezes_per_period
        reset = missed_window and not freeze
        if reset:
            state["current_streak"] = 1
            state["freezes_used"] = 0
        else:
            count = state["current_streak"] + 1
            state["current_streak"] = count
            state["longest_streak"] = max(state["longest_streak"], count)
            state["freezes_used"] += int(freeze)
    return {"state": state, "freezeConsumed": freeze, "reset": reset}


def consume_freeze(state: StreakState, config: StreakConfig) -> StreakUpdate:
    consumed = state["freezes_used"] < config.freezes_per_period
    next_state = state.copy()
    next_state["freezes_used"] += int(consumed)
    return {"state": next_state, "freezeConsumed": consumed, "reset": False}


def is_stale(
    state: StreakState, config: StreakConfig, now: datetime | None = None
) -> bool:
    last = state["last_activity_date"]
    return (
        last is not None
        and (_instant(now or datetime.now(UTC)) - _instant(last)).total_seconds()
        >= config.reset_after_hours * 7200
    )


def _state(row: Row) -> StreakState:
    last = row["last_activity_date"]
    if isinstance(last, str):
        try:
            last = datetime.fromisoformat(last)
        except ValueError:
            last = None
    return {
        "user_id": row["user_id"],
        "activity_kind": row["activity_kind"],
        "current_streak": row["current_streak"],
        "longest_streak": row["longest_streak"],
        "last_activity_date": _instant(last) if isinstance(last, datetime) else None,
        "freezes_used": row["freezes_used"],
    }


class Streaks:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def _find(self, user_id: str, activity_kind: str) -> Row | None:
        return await self.store.find_one(
            _TABLE, user_id=user_id, activity_kind=activity_kind
        )

    async def _lock(self, user_id: str, activity_kind: str) -> None:
        await self.store.lock_key(
            "molecule-streak:" + json.dumps([user_id, activity_kind])
        )

    async def record(
        self, user_id: str, config: StreakConfig, when: datetime | None = None
    ) -> StreakUpdate:
        when = _instant(when or datetime.now(UTC))
        async with self.store.transaction():
            await self._lock(user_id, config.activity_kind)
            prior = await self._find(user_id, config.activity_kind)
            result = compute_update(
                _state(prior)
                if prior
                else initial_state(user_id, config.activity_kind),
                config,
                when,
            )
            state = result["state"]
            if prior is None:
                await self.store.create(_TABLE, {"id": str(uuid4()), **state})
            else:
                changes: Mapping[str, object] = {
                    "current_streak": state["current_streak"],
                    "longest_streak": state["longest_streak"],
                    "freezes_used": state["freezes_used"],
                    "last_activity_date": state["last_activity_date"],
                }
                await self.store.update(_TABLE, changes, id=prior["id"])
            return result

    async def get(self, user_id: str, activity_kind: str) -> StreakState:
        prior = await self._find(user_id, activity_kind)
        return _state(prior) if prior else initial_state(user_id, activity_kind)

    async def freeze(self, user_id: str, config: StreakConfig) -> StreakUpdate:
        async with self.store.transaction():
            await self._lock(user_id, config.activity_kind)
            prior = await self._find(user_id, config.activity_kind)
            if prior is None:
                return {
                    "state": initial_state(user_id, config.activity_kind),
                    "freezeConsumed": False,
                    "reset": False,
                }
            result = consume_freeze(_state(prior), config)
            if result["freezeConsumed"]:
                await self.store.update(
                    _TABLE,
                    {"freezes_used": result["state"]["freezes_used"]},
                    id=prior["id"],
                )
            return result

    async def audit(
        self, user_id: str, config: StreakConfig, now: datetime | None = None
    ) -> bool:
        async with self.store.transaction():
            await self._lock(user_id, config.activity_kind)
            prior = await self._find(user_id, config.activity_kind)
            if not prior or not is_stale(_state(prior), config, now):
                return False
            await self.store.update(
                _TABLE, {"current_streak": 0, "freezes_used": 0}, id=prior["id"]
            )
            return True


class StreakRoutes:
    def __init__(
        self, streaks: Streaks, config: StreakConfigRegistry, sessions: Sessions
    ) -> None:
        self.streaks, self.config, self.sessions = streaks, config, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/streaks")
        router.add_api_route("/{activityKind}", self.record, methods=["POST"])
        router.add_api_route("/{activityKind}", self.read, methods=["GET"])
        router.add_api_route("/{activityKind}/freeze", self.freeze, methods=["POST"])
        return router

    async def _actor(self, request: Request, activity: str) -> str:
        try:
            session = await self.sessions.authenticate(request)
        except ApiError as error:
            if error.status != 401:
                raise
            raise ApiError(
                401,
                "resource.error.unauthorized",
                "Unauthorized.",
                headers=error.headers,
            ) from None
        if not activity or len(activity) > 64:
            raise ApiError(
                400, "streak.error.missingActivityKind", "activity_kind is required"
            )
        return session.user_id

    async def record(self, activityKind: str, request: Request) -> Response:
        actor = await self._actor(request, activityKind)
        with resource_operation(
            "streak.error.recordFailed", "Failed to record streak activity"
        ):
            result = await self.streaks.record(
                actor, await self.config.resolve(activityKind, actor)
            )
        return json_response(result)

    async def read(self, activityKind: str, request: Request) -> Response:
        actor = await self._actor(request, activityKind)
        with resource_operation("streak.error.readFailed", "Failed to read streak"):
            state = await self.streaks.get(actor, activityKind)
        return json_response(state)

    async def freeze(self, activityKind: str, request: Request) -> Response:
        actor = await self._actor(request, activityKind)
        with resource_operation(
            "streak.error.freezeFailed", "Failed to consume streak freeze"
        ):
            result = await self.streaks.freeze(
                actor, await self.config.resolve(activityKind, actor)
            )
        return json_response(result)
