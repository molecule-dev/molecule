"""Authenticated notification inbox and account preference endpoints."""

from __future__ import annotations

from math import isfinite, trunc

from fastapi import APIRouter, Request, Response
from pydantic import TypeAdapter, ValidationError

from molecule_api.config import parse_config_number
from molecule_api.http import ApiError, json_response
from molecule_api.notification_center import (
    NotificationCenterProvider,
    NotificationQuery,
    PreferencePatch,
)
from molecule_api.session import Session, Sessions, resource_id

_PREFERENCES = TypeAdapter(PreferencePatch)


def _page_value(value: str, minimum: int, maximum: int) -> int | None:
    if not value:
        return None
    number = parse_config_number(value)
    if number is None or not isfinite(number):
        return None
    return min(maximum, max(minimum, trunc(number)))


def get_session_user_id(session: Session | None) -> str | None:
    """Get the user ID carried by the authenticated request session."""
    return session.user_id if session is not None else None


class NotificationRoutes:
    def __init__(self, center: NotificationCenterProvider, sessions: Sessions) -> None:
        self.center = center
        self.sessions = sessions

    async def _user(self, request: Request) -> str | None:
        try:
            return get_session_user_id(await self.sessions.authenticate(request))
        except ApiError as error:
            if error.status != 401:
                raise
            return None

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/notifications", self.list, methods=["GET"])
        router.add_api_route(
            "/notifications/unread-count", self.unread, methods=["GET"]
        )
        router.add_api_route(
            "/notifications/preferences", self.get_preferences, methods=["GET"]
        )
        router.add_api_route(
            "/notifications/preferences",
            self.set_preferences,
            methods=["PUT"],
            status_code=204,
        )
        router.add_api_route(
            "/notifications/read-all", self.mark_all, methods=["POST"], status_code=204
        )
        router.add_api_route(
            "/notifications/{id}/read",
            self.mark_read,
            methods=["POST"],
            status_code=204,
        )
        router.add_api_route(
            "/notifications/{id}", self.delete, methods=["DELETE"], status_code=204
        )
        return router

    async def list(self, request: Request) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        query = request.query_params
        options: NotificationQuery = {}
        limit = _page_value(",".join(query.getlist("limit")), 1, 500)
        offset = _page_value(",".join(query.getlist("offset")), 0, 2**63 - 1)
        if limit is not None:
            options["limit"] = limit
        if offset is not None:
            options["offset"] = offset
        if read := query.getlist("read"):
            options["read"] = read == ["true"]
        if value := ",".join(query.getlist("type")):
            options["type"] = value
        return json_response(await self.center.get_all(user, options))

    async def unread(self, request: Request) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        return json_response({"count": await self.center.get_unread_count(user)})

    async def get_preferences(self, request: Request) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        return json_response(await self.center.get_preferences(user))

    async def set_preferences(self, request: Request) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        try:
            preferences = _PREFERENCES.validate_json(await request.body(), strict=True)
        except ValidationError as error:
            raise ApiError(
                400,
                "notification.error.validationFailed",
                "Invalid notification preferences.",
            ) from error
        await self.center.set_preferences(user, preferences)
        return Response(status_code=204)

    async def mark_all(self, request: Request) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        await self.center.mark_all_read(user)
        return Response(status_code=204)

    async def mark_read(self, request: Request, id: str) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        if (identifier := resource_id(id)) is None or not await self.center.mark_read(
            user, identifier
        ):
            return json_response({"error": "Not Found"}, 404)
        return Response(status_code=204)

    async def delete(self, request: Request, id: str) -> Response:
        if not (user := await self._user(request)):
            return json_response({"error": "Unauthorized"}, 401)
        if (identifier := resource_id(id)) is None or not await self.center.delete(
            user, identifier
        ):
            return json_response({"error": "Not Found"}, 404)
        return Response(status_code=204)
