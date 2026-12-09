"""Authenticated activity feed, timelines, and per-user seen positions."""

from datetime import UTC, datetime
from typing import Annotated, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field, JsonValue, StringConstraints

from molecule_api.config import parse_config_json
from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
    resource_pagination,
)
from molecule_api.session import Sessions, resource_id

ActivityText = Annotated[str, StringConstraints(min_length=1, max_length=255)]
_VALIDATION_KEY = "activityFeed.error.validationFailed"


class ActivityInput(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    action: ActivityText
    resourceType: ActivityText
    resourceId: ActivityText
    metadata: dict[str, JsonValue] = Field(default_factory=dict)


class MarkSeenInput(BaseModel):
    model_config = ConfigDict(strict=True)
    upToId: ActivityText


class ActivityFilters(TypedDict, total=False):
    action: str
    resourceType: str
    resourceId: str


class ActivityFeed:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    @staticmethod
    def _row(row: Row) -> Row:
        metadata = row["metadata"]
        if isinstance(metadata, str):
            try:
                return {**row, "metadata": parse_config_json(metadata)}
            except (ValueError, RecursionError):
                pass
        return row

    async def log(self, actor_id: str, activity: ActivityInput) -> Row:
        data = await self.store.create(
            "activities",
            {
                "id": str(uuid4()),
                "actorId": actor_id,
                "metadata": None,
                **activity.model_dump(exclude_unset=True),
            },
        )
        return self._row(data)

    async def page(
        self,
        *,
        resource_type: str | None = None,
        actor_action: str | None = None,
        parent_id: str | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Row:
        filters: ActivityFilters = {}
        if resource_type is not None:
            filters["resourceType"] = resource_type
        if actor_action is not None:
            filters["action"] = actor_action
        if parent_id is not None:
            filters["resourceId"] = parent_id
        rows = await self.store.find_many(
            "activities",
            order_by=(("createdAt", True), "id"),
            limit=limit,
            offset=min(2**63 - 1, max(0, offset)),
            **filters,
        )
        return {
            "data": [self._row(row) for row in rows],
            "total": await self.store.count("activities", **filters),
            "limit": limit,
            "offset": offset,
        }

    async def get_feed(
        self,
        _user_id: str,
        *,
        resource_type: str | None = None,
        actor_action: str | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Row:
        """Return the authenticated activity feed with optional type and action filters."""
        return await self.page(
            resource_type=resource_type,
            actor_action=actor_action,
            limit=limit,
            offset=offset,
        )

    async def get_timeline(
        self, resource_type: str, parent_id: str, *, limit: int = 20, offset: int = 0
    ) -> Row:
        """Return activity for the selected resource."""
        return await self.page(
            resource_type=resource_type, parent_id=parent_id, limit=limit, offset=offset
        )

    async def mark_seen(self, user_id: str, up_to_id: str) -> None:
        await self.store.database.query(
            '''INSERT INTO "activity_seen_status" ("userId", "lastSeenActivityId", "updatedAt")
               VALUES ($1, $2, $3) ON CONFLICT ("userId") DO UPDATE
               SET "lastSeenActivityId" = excluded."lastSeenActivityId", "updatedAt" = excluded."updatedAt"''',
            [user_id, up_to_id, datetime.now(UTC)],
        )

    async def unseen_count(self, user_id: str) -> int:
        result = await self.store.database.query(
            """WITH position AS (
                   SELECT seen."createdAt"
                   FROM "activity_seen_status" status JOIN "activities" seen
                   ON status."lastSeenActivityId" = seen."id" WHERE status."userId" = $1
               )
               SELECT COUNT(*) AS count FROM "activities"
               WHERE NOT EXISTS (SELECT 1 FROM position) OR "createdAt" > (SELECT "createdAt" FROM position)""",
            [user_id],
        )
        return int(result.rows[0]["count"])


class ActivityFeedRoutes:
    def __init__(self, feed: ActivityFeed, sessions: Sessions) -> None:
        self.feed, self.sessions = feed, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/activities")
        router.add_api_route("", self.log, methods=["POST"], status_code=201)
        router.add_api_route("/feed", self.list, methods=["GET"])
        router.add_api_route("/unseen", self.unseen, methods=["GET"])
        router.add_api_route("/seen", self.seen, methods=["POST"], status_code=204)
        router.add_api_route(
            "/{resourceType}/{resourceId}", self.timeline, methods=["GET"]
        )
        return router

    async def log(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        input_ = await parse_resource_input(
            request,
            ActivityInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid activity",
            report_fields=True,
        )
        with resource_operation(
            "activityFeed.error.logFailed", "Failed to log activity"
        ):
            return json_response(await self.feed.log(session.user_id, input_), 201)

    async def list(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        params = request.query_params
        with resource_operation(
            "activityFeed.error.feedFailed", "Failed to get activity feed"
        ):
            return json_response(
                await self.feed.get_feed(
                    session.user_id,
                    resource_type=params.get("resourceType"),
                    actor_action=params.get("action"),
                    **resource_pagination(request, retain_offset=True),
                )
            )

    async def unseen(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        with resource_operation(
            "activityFeed.error.unseenFailed", "Failed to get unseen count"
        ):
            return json_response(
                {"count": await self.feed.unseen_count(session.user_id)}
            )

    async def seen(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        input_ = await parse_resource_input(
            request,
            MarkSeenInput,
            validation_key=_VALIDATION_KEY,
            message="Invalid activity ID",
            report_fields=True,
        )
        activity_id = resource_id(input_.upToId)
        if activity_id is None:
            raise ApiError(400, _VALIDATION_KEY, "Invalid activity ID")
        with resource_operation(
            "activityFeed.error.markSeenFailed", "Failed to mark activities as seen"
        ):
            await self.feed.mark_seen(session.user_id, activity_id)
        return Response(status_code=204)

    async def timeline(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        try:
            await self.sessions.authenticate(request)
        except ApiError as error:
            if error.status == 401:
                raise ApiError(401, "auth.unauthorized", "Unauthorized") from error
            raise
        with resource_operation(
            "activityFeed.error.timelineFailed", "Failed to get timeline"
        ):
            return json_response(
                await self.feed.get_timeline(
                    resourceType,
                    resourceId,
                    **resource_pagination(request, retain_offset=True),
                )
            )
