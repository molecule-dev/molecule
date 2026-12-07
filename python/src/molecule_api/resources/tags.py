"""Manage global tags and authorized parent associations."""

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from inspect import isawaitable
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.permissions import Permissions
from molecule_api.session import Session, Sessions, resource_id
from molecule_api.slug import slugify, unique_slug_in_table

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class TagOwnership:
    resource_type: str
    resource_id: str
    user_id: str


type TagOwnershipResolver = Callable[[TagOwnership], bool | Awaitable[bool]]


class TagOwnershipResolvers:
    """Resolve write authorization separately for each parent resource."""

    def __init__(self) -> None:
        self._resolvers: dict[str, TagOwnershipResolver] = {}

    def register(self, resource_type: str, resolver: TagOwnershipResolver) -> None:
        self._resolvers[resource_type] = resolver

    def get(self, resource_type: str) -> TagOwnershipResolver | None:
        return self._resolvers.get(resource_type)

    def unregister(self, resource_type: str) -> bool:
        return self._resolvers.pop(resource_type, None) is not None

    def clear(self) -> None:
        self._resolvers.clear()

    async def allows(self, context: TagOwnership) -> bool:
        resolver = self.get(context.resource_type)
        if resolver is None:
            return False
        try:
            result = resolver(context)
            return (await result if isawaitable(result) else result) is True
        except Exception:  # noqa: BLE001 - application resolver failures deny association writes
            logger.warning("Tag ownership resolver failed")
            return False


class TagFields(BaseModel):
    model_config = ConfigDict(strict=True)
    name: str | None = Field(default=None, max_length=100)
    color: str | None = Field(default=None, max_length=7)
    description: str | None = None


class AttachTag(BaseModel):
    model_config = ConfigDict(strict=True)
    tagId: str


def _not_found() -> ApiError:
    return ApiError(404, "tag.error.notFound", "Tag not found")


class Tags:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def list_tags(self) -> list[Row]:
        return await self.store.find_many("tags", order_by=("name", "id"), limit=None)

    async def create(
        self, name: str, color: str | None, description: str | None
    ) -> Row:
        name = name.strip()
        if not name:
            raise ApiError(400, "tag.error.nameRequired", "Tag name is required")
        if not slugify(name, max_length=120):
            raise ApiError(400, "tag.error.invalidName", "Tag name is invalid")
        async with self.store.transaction():
            await self.store.lock_key("molecule-tags:slug")
            slug = await unique_slug_in_table(
                self.store, "tags", "slug", name, max_length=120
            )
            return await self.store.create(
                "tags",
                {
                    "id": str(uuid4()),
                    "name": name,
                    "slug": slug,
                    "color": color,
                    "description": description,
                },
            )

    async def get(self, tag_id: str) -> Row | None:
        return await self.store.find_one("tags", id=tag_id)

    async def update(self, tag_id: str, fields: dict[str, object]) -> Row | None:
        return await self.store.update(
            "tags", {**fields, "updatedAt": datetime.now(UTC)}, id=tag_id
        )

    async def delete(self, tag_id: str) -> bool:
        return bool(await self.store.delete("tags", id=tag_id))

    async def popular(self, limit: int = 20) -> list[Row]:
        result = await self.store.database.query(
            """SELECT t."id", t."name", t."slug", t."color", COUNT(rt."id") AS "count"
               FROM "tags" t LEFT JOIN "resource_tags" rt ON rt."tagId" = t."id"
               GROUP BY t."id", t."name", t."slug", t."color"
               ORDER BY COUNT(rt."id") DESC, t."name", t."id" LIMIT $1""",
            [min(100, max(1, limit))],
        )
        return result.rows

    async def list_resources(self, slug: str, resource_type: str | None) -> Row | None:
        tag = await self.store.find_one("tags", slug=slug)
        if tag is None:
            return None
        query = {"tagId": tag["id"]}
        if resource_type:
            query["resourceType"] = resource_type
        rows = await self.store.find_many(
            "resource_tags", order_by=(("createdAt", True), "id"), limit=None, **query
        )
        return {
            "tag": tag,
            "resources": [
                {
                    "resourceType": row["resourceType"],
                    "resourceId": row["resourceId"],
                    "taggedAt": row["createdAt"],
                }
                for row in rows
            ],
        }

    async def add(
        self, tag_id: str, resource_type: str, identifier: str
    ) -> tuple[Row, bool]:
        link = {
            "tagId": tag_id,
            "resourceType": resource_type,
            "resourceId": identifier,
        }
        async with self.store.transaction():
            if await self.store.find_one_for_update("tags", id=tag_id) is None:
                raise _not_found()
            existing = await self.store.find_one("resource_tags", **link)
            if existing is not None:
                return existing, False
            created = await self.store.create(
                "resource_tags",
                {"id": str(uuid4()), **link},
                unique=tuple(link),
            )
            return created, True

    async def remove(self, tag_id: str, resource_type: str, identifier: str) -> bool:
        return bool(
            await self.store.delete(
                "resource_tags",
                tagId=tag_id,
                resourceType=resource_type,
                resourceId=identifier,
            )
        )


def _is_admin(session: Session) -> bool:
    claims = session.claims
    roles, permissions = claims.get("roles"), claims.get("permissions")
    return (
        claims.get("isAdmin") is True
        or claims.get("role") == "admin"
        or (isinstance(roles, list) and "admin" in roles)
        or (
            isinstance(permissions, list)
            and ("admin" in permissions or "tag:manage" in permissions)
        )
    )


class TagRoutes:
    def __init__(
        self,
        tags: Tags,
        sessions: Sessions,
        owners: TagOwnershipResolvers,
        permissions: Permissions,
    ) -> None:
        self.tags, self.sessions, self.owners, self.permissions = (
            tags,
            sessions,
            owners,
            permissions,
        )

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/tags", self.list, methods=["GET"])
        router.add_api_route("/tags", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/tags/popular", self.popular, methods=["GET"])
        router.add_api_route("/tags/{slug}/resources", self.resources, methods=["GET"])
        router.add_api_route("/tags/{id}", self.read, methods=["GET"])
        router.add_api_route("/tags/{id}", self.update, methods=["PATCH"])
        router.add_api_route(
            "/tags/{id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/{resourceType}/{resourceId}/tags",
            self.add,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/{resourceType}/{resourceId}/tags/{tagId}",
            self.remove,
            methods=["DELETE"],
            status_code=204,
        )
        return router

    async def _require_admin(self, request: Request) -> None:
        session = await self.sessions.authenticate(request)
        if _is_admin(session):
            return
        try:
            if (
                self.permissions.has_provider()
                and await self.permissions.can(
                    f"user:{session.user_id}", "manage", "tag"
                )
                is True
            ):
                return
        except Exception:  # noqa: BLE001 - an unavailable permissions provider cannot grant access
            logger.debug("Tag permissions check failed")
        raise ApiError(
            403, "tag.error.forbidden", "Admin access required to manage tags"
        )

    async def _require_owner(
        self, request: Request, resource_type: str, identifier: str
    ) -> str:
        session = await self.sessions.authenticate(request)
        normalized = resource_id(identifier)
        if (
            not normalized
            or len(resource_type) > 50
            or not await self.owners.allows(
                TagOwnership(resource_type, normalized, session.user_id)
            )
        ):
            raise _not_found()
        return normalized

    async def list(self) -> Response:
        return json_response(await self.tags.list_tags())

    async def popular(self, request: Request) -> Response:
        return json_response(
            await self.tags.popular(resource_pagination(request)["limit"])
        )

    async def resources(self, slug: str, request: Request) -> Response:
        matches = await self.tags.list_resources(
            slug, request.query_params.get("resourceType")
        )
        if matches is None:
            raise _not_found()
        return json_response(matches)

    async def create(self, request: Request) -> Response:
        await self._require_admin(request)
        data = await parse_resource_input(
            request,
            TagFields,
            validation_key="tag.error.invalidName",
            message="Invalid tag",
        )
        return json_response(
            await self.tags.create(data.name or "", data.color, data.description), 201
        )

    async def read(self, id: str) -> Response:
        normalized = resource_id(id)
        tag = await self.tags.get(normalized) if normalized else None
        if tag is None:
            raise _not_found()
        return json_response(tag)

    async def update(self, id: str, request: Request) -> Response:
        await self._require_admin(request)
        normalized = resource_id(id)
        if normalized is None:
            raise _not_found()
        patch = await parse_resource_input(
            request,
            TagFields,
            validation_key="tag.error.invalidName",
            message="Invalid tag",
        )
        if "name" in patch.model_fields_set and patch.name is None:
            raise ApiError(400, "tag.error.invalidName", "Tag name is invalid")
        tag = await self.tags.update(normalized, patch.model_dump(exclude_unset=True))
        if tag is None:
            raise _not_found()
        return json_response(tag)

    async def delete(self, id: str, request: Request) -> Response:
        await self._require_admin(request)
        normalized = resource_id(id)
        if not normalized or not await self.tags.delete(normalized):
            raise _not_found()
        return Response(status_code=204)

    async def add(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        normalized = await self._require_owner(request, resourceType, resourceId)
        data = await parse_resource_input(
            request,
            AttachTag,
            validation_key="tag.error.tagIdRequired",
            message="tagId is required",
        )
        if not data.tagId:
            raise ApiError(400, "tag.error.tagIdRequired", "tagId is required")
        tag_id = resource_id(data.tagId)
        if tag_id is None:
            raise _not_found()
        tag, created = await self.tags.add(tag_id, resourceType, normalized)
        return json_response(tag, 201 if created else 200)

    async def remove(
        self, resourceType: str, resourceId: str, tagId: str, request: Request
    ) -> Response:
        normalized = await self._require_owner(request, resourceType, resourceId)
        tag_id = resource_id(tagId)
        if not tag_id or not await self.tags.remove(tag_id, resourceType, normalized):
            raise ApiError(
                404, "tag.error.associationNotFound", "Tag association not found"
            )
        return Response(status_code=204)
