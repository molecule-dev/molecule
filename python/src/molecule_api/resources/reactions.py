"""Polymorphic reactions with an optional application parent policy."""

from collections import Counter
from collections.abc import Sequence
from typing import Annotated

from fastapi import APIRouter, Request, Response
from pydantic import AfterValidator, BaseModel, Field

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.resources.access import ResourceAccess, ResourceAccessPolicies
from molecule_api.session import Sessions

DEFAULT_REACTION_TYPES = ("like", "love", "laugh", "wow", "sad", "angry")
_TABLE = "reactions"
_KEY = ("resourceType", "resourceId", "userId", "type")


def _validate_type(value: str) -> str:
    if len(value.encode("utf-16-le", "surrogatepass")) > 100:
        raise ValueError("A reaction type can contain at most 50 UTF-16 code units")
    return value


def _require_resource(resource_type: str, resource_id: str) -> None:
    if not resource_type or not resource_id:
        raise ApiError(
            400, "reaction.error.missingResource", "Resource type and ID are required"
        )


ReactionType = Annotated[
    str, Field(min_length=1, max_length=50), AfterValidator(_validate_type)
]


class ReactionAccessError(ApiError):
    """Use the same HTTP response for missing and inaccessible parent resources."""

    def __init__(self) -> None:
        super().__init__(404, "resource.error.notFound", "Not found.")


class ReactionInput(BaseModel):
    """The reaction type is an app-supplied label of up to 50 characters."""

    type: ReactionType


class ReactionRemovalInput(BaseModel):
    """A specific reaction to remove, or all the viewer's types when omitted."""

    type: ReactionType | None = None


class Reactions:
    """Store and summarize one reaction for each parent, user, and type."""

    def __init__(self, store: DataStore, policies: ResourceAccessPolicies) -> None:
        self.store = store
        self.policies = policies

    async def add(
        self, resource_type: str, resource_id: str, user_id: str, type: str
    ) -> Row:
        """Authorize creation and preserve the original row on repeated writes."""
        fields = {
            "resourceType": resource_type,
            "resourceId": resource_id,
            "userId": user_id,
            "type": type,
        }
        async with self.store.transaction():
            if not await self.policies.allows(
                ResourceAccess(resource_type, resource_id, "create", user_id)
            ):
                raise ReactionAccessError()
            return await self.store.create(_TABLE, fields, unique=_KEY)

    async def remove(
        self,
        resource_type: str,
        resource_id: str,
        user_id: str,
        type: str | None = None,
    ) -> None:
        """Remove one type, or all types owned by the user on this parent."""
        filters = {"type": type} if type else {}
        await self.store.delete(
            _TABLE,
            resourceType=resource_type,
            resourceId=resource_id,
            userId=user_id,
            **filters,
        )

    async def remove_parent(self, resource_type: str, resource_id: str) -> None:
        """Remove reactions when their owning parent is deleted."""
        await self.store.delete(
            _TABLE, resourceType=resource_type, resourceId=resource_id
        )

    async def summary(
        self, resource_type: str, resource_id: str, user_id: str | None = None
    ) -> Row:
        """Count all reactions and include the viewer's own reaction types."""
        rows = await self.store.find_many(
            _TABLE, limit=None, resourceType=resource_type, resourceId=resource_id
        )
        return {
            "total": len(rows),
            "counts": dict(Counter(row["type"] for row in rows)),
            "userReactions": [row["type"] for row in rows if row["userId"] == user_id],
        }

    async def for_user(
        self, resource_type: str, resource_id: str, user_id: str
    ) -> list[Row]:
        """Return the rows a specific user owns on a resource."""
        return await self.store.find_many(
            _TABLE,
            limit=None,
            resourceType=resource_type,
            resourceId=resource_id,
            userId=user_id,
        )

    async def counts(self, resource_type: str, resource_id: str) -> dict[str, int]:
        """Return counts for all types on a resource."""
        return (await self.summary(resource_type, resource_id))["counts"]

    async def of_type_on_parents(
        self, resource_type: str, parent_ids: Sequence[str], type: str
    ) -> list[Row]:
        """Fetch only the fields needed to hydrate reaction counts across a page."""
        if not parent_ids:
            return []
        slots = ", ".join(f"${index}" for index in range(3, len(parent_ids) + 3))
        result = await self.store.database.query(
            'SELECT "resourceId", "userId" FROM "reactions" WHERE "resourceType" = $1 '
            f'AND "type" = $2 AND "resourceId" IN ({slots})',
            (resource_type, type, *parent_ids),
        )
        return result.rows


class ReactionRoutes:
    """Expose authenticated writes and policy-checked summaries."""

    def __init__(self, reactions: Reactions, sessions: Sessions) -> None:
        self.reactions = reactions
        self.sessions = sessions

    def router(self) -> APIRouter:
        """Mount the three polymorphic reaction methods."""
        router = APIRouter()
        path = "/{resource_type}/{resource_id}/reactions"
        router.add_api_route(path, self.create, methods=["POST"], status_code=201)
        router.add_api_route(path, self.delete, methods=["DELETE"], status_code=204)
        router.add_api_route(path, self.list, methods=["GET"])
        return router

    async def create(
        self, request: Request, resource_type: str, resource_id: str
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        _require_resource(resource_type, resource_id)
        body = await parse_resource_input(
            request,
            ReactionInput,
            validation_key="reaction.error.validationFailed",
            message="Invalid reaction type.",
            report_fields=True,
        )
        with resource_operation(
            "reaction.error.createFailed", "Failed to add reaction"
        ):
            reaction = await self.reactions.add(
                resource_type, resource_id, user, body.type
            )
            return json_response(reaction, 201)

    async def delete(
        self, request: Request, resource_type: str, resource_id: str
    ) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        _require_resource(resource_type, resource_id)
        with resource_operation(
            "reaction.error.deleteFailed", "Failed to remove reaction"
        ):
            async with self.reactions.store.transaction():
                if not await self.reactions.policies.allows(
                    ResourceAccess(resource_type, resource_id, "read", user)
                ):
                    raise ReactionAccessError()
                await self.reactions.remove(
                    resource_type, resource_id, user, request.query_params.get("type")
                )
        return Response(status_code=204)

    async def list(
        self, request: Request, resource_type: str, resource_id: str
    ) -> Response:
        _require_resource(resource_type, resource_id)
        user = await self.sessions.viewer(request)
        with resource_operation("reaction.error.listFailed", "Failed to get reactions"):
            if not await self.reactions.policies.allows(
                ResourceAccess(resource_type, resource_id, "read", user)
            ):
                raise ReactionAccessError()
            return json_response(
                await self.reactions.summary(resource_type, resource_id, user)
            )
