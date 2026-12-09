"""Private bookmarks, folder lists, and idempotent storage."""

from functools import partial
from typing import Annotated, Required, TypedDict

from fastapi import APIRouter, Request, Response
from pydantic import AfterValidator, BaseModel, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    json_response,
    parse_resource_input,
    resource_operation,
    resource_pagination,
)
from molecule_api.session import Sessions
from molecule_api.validation import validate_utf16_limit

_TABLE = "bookmarks"
_KEY = ("userId", "resourceType", "resourceId")
Identifier = Annotated[
    str,
    StringConstraints(min_length=1, max_length=255),
    AfterValidator(partial(validate_utf16_limit, maximum=255)),
]


class BookmarkInput(BaseModel):
    """The polymorphic resource to save and its optional folder."""

    resourceType: Identifier
    resourceId: Identifier
    folder: Identifier | None = None

    @field_validator("folder", mode="before")
    @classmethod
    def folder_if_supplied(cls, value: str | None) -> str:
        if value is None:
            raise ValueError("An explicitly supplied folder must be a string")
        return value


class BookmarkFilters(TypedDict, total=False):
    userId: Required[str]
    resourceType: str
    folder: str


class Bookmarks:
    """Read and write bookmarks scoped to their owner."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def add(
        self,
        user_id: str,
        resource_type: str,
        resource_id: str,
        folder: str | None = None,
    ) -> Row:
        """Return the original bookmark on repeated writes to the same target."""
        return await self.store.create(
            _TABLE,
            {
                "userId": user_id,
                "resourceType": resource_type,
                "resourceId": resource_id,
                "folder": folder,
            },
            unique=_KEY,
        )

    async def remove(self, user_id: str, resource_type: str, resource_id: str) -> None:
        """Remove a particular bookmark if it belongs to the viewer."""
        await self.store.delete(
            _TABLE, userId=user_id, resourceType=resource_type, resourceId=resource_id
        )

    async def get_bookmarks(
        self,
        user_id: str,
        *,
        resource_type: str | None = None,
        folder: str | None = None,
        limit: int = 20,
        offset: int = 0,
    ) -> Row:
        """Page the viewer's bookmarks using optional resource and folder filters."""
        where: BookmarkFilters = {"userId": user_id}
        if resource_type:
            where["resourceType"] = resource_type
        if folder:
            where["folder"] = folder
        rows = await self.store.find_many(
            _TABLE,
            order_by="createdAt",
            descending=True,
            limit=limit,
            offset=offset,
            **where,
        )
        return {
            "data": rows,
            "total": await self.store.count(_TABLE, **where),
            "limit": limit,
            "offset": offset,
        }

    async def is_bookmarked(
        self, user_id: str, resource_type: str, resource_id: str
    ) -> bool:
        """Check bookmark membership for the viewer."""
        return bool(
            await self.store.find_one(
                _TABLE,
                userId=user_id,
                resourceType=resource_type,
                resourceId=resource_id,
            )
        )

    async def get_folders(self, user_id: str) -> list[str]:
        """List the distinct named folders for the viewer."""
        rows = await self.store.find_many(_TABLE, limit=None, userId=user_id)
        return sorted(
            {row["folder"] for row in rows if row["folder"]},
            key=lambda folder: folder.encode("utf-16-be"),
        )


class BookmarkRoutes:
    """Mount the authenticated bookmark endpoints."""

    def __init__(self, bookmarks: Bookmarks, sessions: Sessions) -> None:
        self.bookmarks = bookmarks
        self.sessions = sessions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route(
            "/bookmarks", self.create, methods=["POST"], status_code=201
        )
        router.add_api_route("/bookmarks", self.list, methods=["GET"])
        router.add_api_route("/bookmarks/folders", self.folders, methods=["GET"])
        router.add_api_route(
            "/bookmarks/check/{resource_type}/{resource_id}",
            self.check,
            methods=["GET"],
        )
        router.add_api_route(
            "/bookmarks/{resource_type}/{resource_id}",
            self.delete,
            methods=["DELETE"],
            status_code=204,
        )
        return router

    async def create(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            BookmarkInput,
            validation_key="bookmark.error.validationFailed",
            message="Invalid bookmark.",
            report_fields=True,
        )
        with resource_operation(
            "bookmark.error.createFailed", "Failed to add bookmark"
        ):
            result = await self.bookmarks.add(
                user, body.resourceType, body.resourceId, body.folder
            )
        return json_response(result, 201)

    async def list(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        with resource_operation(
            "bookmark.error.listFailed", "Failed to list bookmarks"
        ):
            page = await self.bookmarks.get_bookmarks(
                user,
                resource_type=request.query_params.get("resourceType"),
                folder=request.query_params.get("folder"),
                **resource_pagination(request),
            )
        return json_response(page)

    async def folders(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        with resource_operation(
            "bookmark.error.foldersFailed", "Failed to list folders"
        ):
            folders = await self.bookmarks.get_folders(user)
        return json_response({"folders": folders})

    async def check(
        self, request: Request, resource_type: str, resource_id: str
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        with resource_operation(
            "bookmark.error.checkFailed", "Failed to check bookmark"
        ):
            found = await self.bookmarks.is_bookmarked(user, resource_type, resource_id)
        return json_response({"bookmarked": found})

    async def delete(
        self, request: Request, resource_type: str, resource_id: str
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        with resource_operation(
            "bookmark.error.deleteFailed", "Failed to remove bookmark"
        ):
            await self.bookmarks.remove(user, resource_type, resource_id)
        return Response(status_code=204)
