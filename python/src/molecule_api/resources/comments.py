"""FastAPI routes for threaded comments and moderation."""

import re

from fastapi import APIRouter, Request, Response

from molecule_api.database import Row
from molecule_api.http import (
    ApiError,
    ResourcePage,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.js_values import js_decimal_prefix, js_trim
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.access import ResourceAccess
from molecule_api.resources.comment_service import (
    CommentCreate,
    Comments,
    CommentUpdate,
    comment_not_found,
    comment_validation_errors,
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
    def _parent_parameters(resource_type: str, parent_id: str) -> tuple[str, str]:
        resource_type, parent_id = js_trim(resource_type), js_trim(parent_id)
        if not parent_id or not _RESOURCE_TYPE.fullmatch(resource_type):
            raise ApiError(
                400,
                "comment.error.missingResource",
                "Resource type and ID are required",
            )
        return resource_type, parent_id

    @staticmethod
    def _page(request: Request) -> ResourcePage:
        query = request.query_params
        limit = js_decimal_prefix(",".join(query.getlist("limit")), default=20)
        offset = js_decimal_prefix(",".join(query.getlist("offset")))
        return {"limit": min(100, max(1, limit)), "offset": max(0, offset)}

    async def _check_read(
        self, resource_type: str, parent_id: str, viewer: str | None
    ) -> None:
        if not await self.comments.policies.allows(
            ResourceAccess(resource_type, parent_id, "read", viewer)
        ):
            raise comment_not_found()

    async def _read(self, comment_id: str, viewer: str | None) -> Row:
        comment_id = js_trim(comment_id)
        if not comment_id:
            raise ApiError(400, "comment.error.missingId", "Comment ID is required")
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
        resource_type, parent_id = self._parent_parameters(resource_type, parent_id)
        with resource_operation(
            "comment.error.createFailed", "Failed to create comment", headers=headers
        ):
            data = await parse_resource_input(
                request,
                CommentCreate,
                validation_key="comment.error.validationFailed",
                message="Invalid comment.",
                report_fields=lambda payload: comment_validation_errors(payload, creation=True),
            )
            comment = await self.comments.create(resource_type, parent_id, user, data)
            response = json_response(comment, 201)
            response.headers.update(headers)
            return response

    async def list(
        self, request: Request, resource_type: str, parent_id: str
    ) -> Response:
        resource_type, parent_id = self._parent_parameters(resource_type, parent_id)
        with resource_operation("comment.error.listFailed", "Failed to list comments"):
            await self._check_read(
                resource_type, parent_id, await self.sessions.viewer(request)
            )
            page = await self.comments.by_resource(
                resource_type,
                parent_id,
                descending=request.query_params.get("order") != "asc",
                **self._page(request),
            )
            return json_response(page)

    async def count(
        self, request: Request, resource_type: str, parent_id: str
    ) -> Response:
        resource_type, parent_id = self._parent_parameters(resource_type, parent_id)
        with resource_operation("comment.error.countFailed", "Failed to count comments"):
            await self._check_read(
                resource_type, parent_id, await self.sessions.viewer(request)
            )
            return json_response(
                {"count": await self.comments.count(resource_type, parent_id)}
            )

    async def read(self, request: Request, comment_id: str) -> Response:
        with resource_operation("comment.error.readFailed", "Failed to read comment"):
            return json_response(
                await self._read(comment_id, await self.sessions.viewer(request))
            )

    async def update(self, request: Request, comment_id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        headers = await resource_rate_limit(
            self.rate_limit, "comment:mutate", request, user
        )
        with resource_operation(
            "comment.error.updateFailed", "Failed to update comment", headers=headers
        ):
            data = await parse_resource_input(
                request,
                CommentUpdate,
                validation_key="comment.error.validationFailed",
                message="Invalid comment.",
                report_fields=comment_validation_errors,
            )
            existing = await self._read(comment_id, user)
            if existing["userId"] != user:
                raise ApiError(
                    403,
                    "comment.error.forbidden",
                    "Only the comment author can edit this comment",
                )
            item = await self.comments.update(existing["id"], user, data)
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
        with resource_operation(
            "comment.error.deleteFailed", "Failed to delete comment", headers=headers
        ):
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
            if not await self.comments.delete(existing["id"], user):
                raise comment_not_found()
            return Response(status_code=204, headers=headers)

    async def replies(self, request: Request, comment_id: str) -> Response:
        with resource_operation("comment.error.repliesFailed", "Failed to list replies"):
            parent = await self._read(comment_id, await self.sessions.viewer(request))
            page = await self.comments.replies(
                parent["id"],
                descending=request.query_params.get("order") == "desc",
                **self._page(request),
            )
            return json_response(page)
