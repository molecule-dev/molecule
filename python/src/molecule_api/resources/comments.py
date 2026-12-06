"""FastAPI routes for threaded comments and moderation."""

import re

from fastapi import APIRouter, Request, Response

from molecule_api.database import Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import ResourceAccess
from molecule_api.resources.comment_service import (
    CommentCreate,
    Comments,
    CommentUpdate,
    comment_not_found,
)
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions, unauthorized

_RESOURCE_TYPE = re.compile(r"[a-z][a-z0-9_-]{0,63}", re.IGNORECASE | re.ASCII)


class CommentRoutes:
    """Expose comment lists, count, threaded replies and authorized mutations."""

    def __init__(
        self,
        comments: Comments,
        sessions: Sessions,
        rate_limit: RateLimitProvider | None,
        *,
        allow_guests: bool = False,
    ) -> None:
        self.comments = comments
        self.sessions = sessions
        self.rate_limit = rate_limit
        self.allow_guests = allow_guests

    def router(self) -> APIRouter:
        """Mount the seven paths exposed by the original Molecule scaffold."""
        router = APIRouter()
        parent = "/{resource_type}/{parent_id}/comments"
        item = "/comments/{comment_id}"
        router.add_api_route(parent, self.create, methods=["POST"], status_code=201)
        router.add_api_route(parent, self.list, methods=["GET"])
        router.add_api_route(f"{parent}/count", self.count, methods=["GET"])
        router.add_api_route(item, self.read, methods=["GET"])
        router.add_api_route(item, self.update, methods=["PUT"])
        router.add_api_route(item, self.delete, methods=["DELETE"], status_code=204)
        router.add_api_route(f"{item}/replies", self.replies, methods=["GET"])
        return router

    @staticmethod
    def _validate_parent(resource_type: str) -> None:
        if not _RESOURCE_TYPE.fullmatch(resource_type):
            raise ApiError(
                400,
                "comment.error.missingResource",
                "Resource type and ID are required",
            )

    async def _check_read(
        self, resource_type: str, parent_id: str, viewer: str | None
    ) -> None:
        if not await self.comments.policies.allows(
            ResourceAccess(resource_type, parent_id, "read", viewer)
        ):
            raise comment_not_found()

    async def _read(self, comment_id: str, viewer: str | None) -> Row:
        item = await self.comments.read(comment_id)
        if item is None:
            raise comment_not_found()
        await self._check_read(item["resourceType"], item["resourceId"], viewer)
        return item

    async def create(
        self, request: Request, resource_type: str, parent_id: str
    ) -> Response:
        user = await self.sessions.viewer(request)
        headers = await resource_rate_limit(
            self.rate_limit, "comment:create", request, user
        )
        if user is None and not self.allow_guests:
            raise unauthorized()
        self._validate_parent(resource_type)
        data = await parse_resource_input(
            request,
            CommentCreate,
            validation_key="comment.error.validationFailed",
            message="Invalid comment.",
        )
        comment = await self.comments.create(resource_type, parent_id, user, data)
        response = json_response(comment, 201)
        response.headers.update(headers)
        return response

    async def list(
        self, request: Request, resource_type: str, parent_id: str
    ) -> Response:
        self._validate_parent(resource_type)
        await self._check_read(
            resource_type, parent_id, await self.sessions.viewer(request)
        )
        page = await self.comments.by_resource(
            resource_type,
            parent_id,
            descending=request.query_params.get("order") != "asc",
            **resource_pagination(request),
        )
        return json_response(page)

    async def count(
        self, request: Request, resource_type: str, parent_id: str
    ) -> Response:
        self._validate_parent(resource_type)
        await self._check_read(
            resource_type, parent_id, await self.sessions.viewer(request)
        )
        return json_response(
            {"count": await self.comments.count(resource_type, parent_id)}
        )

    async def read(self, request: Request, comment_id: str) -> Response:
        return json_response(
            await self._read(comment_id, await self.sessions.viewer(request))
        )

    async def update(self, request: Request, comment_id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        headers = await resource_rate_limit(
            self.rate_limit, "comment:mutate", request, user
        )
        data = await parse_resource_input(
            request,
            CommentUpdate,
            validation_key="comment.error.validationFailed",
            message="Invalid comment.",
        )
        existing = await self._read(comment_id, user)
        if existing["userId"] != user:
            raise ApiError(
                403,
                "comment.error.forbidden",
                "Only the comment author can edit this comment",
            )
        item = await self.comments.update(comment_id, user, data)
        if item is None:
            raise comment_not_found()
        response = json_response(item)
        response.headers.update(headers)
        return response

    async def delete(self, request: Request, comment_id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        headers = await resource_rate_limit(
            self.rate_limit, "comment:mutate", request, user
        )
        existing = await self._read(comment_id, user)
        policies = self.comments.policies
        if existing["userId"] != user and (
            not policies
            or not await policies.allows(
                ResourceAccess(
                    existing["resourceType"], existing["resourceId"], "moderate", user
                )
            )
        ):
            raise ApiError(
                403,
                "comment.error.forbidden",
                "Only the comment author or resource owner can delete this comment",
            )
        if not await self.comments.delete(comment_id, user):
            raise comment_not_found()
        return Response(status_code=204, headers=headers)

    async def replies(self, request: Request, comment_id: str) -> Response:
        if self.comments.policies:
            await self._read(comment_id, await self.sessions.viewer(request))
        page = await self.comments.replies(
            comment_id,
            descending=request.query_params.get("order") == "desc",
            **resource_pagination(request),
        )
        return json_response(page)
