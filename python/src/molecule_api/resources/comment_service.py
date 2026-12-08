"""Comments, threaded replies and moderation through the shared data store."""

import re
from datetime import UTC, datetime, timedelta
from typing import Annotated
from uuid import UUID

from pydantic import BaseModel, BeforeValidator, StringConstraints, field_validator
from pydantic_core import PydanticCustomError

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, validation_input_type
from molecule_api.js_values import js_trim
from molecule_api.resources.access import ResourceAccess, ResourceAccessPolicies
from molecule_api.resources.comment_numbers import CommentNumbers
from molecule_api.session import resource_id

_TABLE = "comments"
_PUBLIC_PROFILE_FIELDS = ("id", "username", "name", "bio", "avatar")
_UUID = re.compile(
    r"(?:(?i:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"
    r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)",
    re.ASCII,
)


def _trim(value: object) -> object:
    return js_trim(value) if isinstance(value, str) else value


Body = Annotated[
    str, StringConstraints(min_length=1, max_length=10_000), BeforeValidator(_trim)
]
Name = Annotated[
    str, StringConstraints(min_length=1, max_length=120), BeforeValidator(_trim)
]


def comment_validation_errors(value: object, *, creation: bool = False) -> list[str]:
    if not isinstance(value, dict):
        return [
            f": Invalid input: expected object, received {validation_input_type(value)}"
        ]
    errors = []
    limits: dict[str, int | None] = {"body": 10_000}
    if creation:
        limits.update(parentId=None, authorName=120)
    for name, maximum in limits.items():
        if name not in value and name != "body":
            continue
        item = value.get(name)
        if not isinstance(item, str):
            observed = validation_input_type(item) if name in value else "undefined"
            errors.append(f"{name}: Invalid input: expected string, received {observed}")
        elif maximum is None:
            if _UUID.fullmatch(item) is None:
                errors.append(f"{name}: Invalid UUID")
        else:
            length = len(js_trim(item))
            if length < 1:
                errors.append(
                    f"{name}: Too small: expected string to have >=1 characters"
                )
            elif length > maximum:
                errors.append(
                    f"{name}: Too big: expected string to have <={maximum} characters"
                )
    return errors


class CommentUpdate(BaseModel):
    """Fields a comment author may edit."""

    body: Body


class CommentCreate(CommentUpdate):
    """Body, optional parent comment and guest display name."""

    parentId: UUID | None = None
    authorName: Name | None = None

    @field_validator("parentId", mode="before")
    @classmethod
    def _uuid(cls, value: object) -> object:
        if isinstance(value, UUID):
            return value
        if not isinstance(value, str) or _UUID.fullmatch(value) is None:
            raise PydanticCustomError("comment_uuid", "Invalid UUID")
        return value

    @field_validator("authorName", mode="before")
    @classmethod
    def _optional_name(cls, value: object) -> object:
        if value is None:
            raise PydanticCustomError("comment_name_type", "Expected a string")
        return value


def comment_not_found() -> ApiError:
    """Keep absent and inaccessible comments indistinguishable."""
    return ApiError(404, "resource.error.notFound", "Not found.")


class Comments:
    """Perform numbered comment operations independently of the HTTP adapter."""

    def __init__(
        self,
        store: DataStore,
        policies: ResourceAccessPolicies,
        *,
        author_profiles: bool,
    ) -> None:
        self.store = store
        self.policies = policies
        self.numbers = CommentNumbers(store)
        self.author_profiles = author_profiles

    async def create(
        self,
        resource_type: str,
        parent_id: str,
        user_id: str | None,
        data: CommentCreate,
    ) -> Row:
        """Authorize the parent and commit the comment and its number together."""
        async with self.store.transaction():
            if not await self.policies.allows(
                ResourceAccess(resource_type, parent_id, "create", user_id)
            ):
                raise comment_not_found()
            thread_id = str(data.parentId) if data.parentId is not None else None
            if thread_id is not None and not await self.store.find_one(
                _TABLE, id=thread_id, resourceType=resource_type, resourceId=parent_id
            ):
                raise comment_not_found()
            if user_id is None and data.authorName is None:
                raise ApiError(
                    400,
                    "comment.error.validationFailed",
                    "authorName: Name is required",
                )
            row = await self.store.create(
                _TABLE,
                {
                    "resourceType": resource_type,
                    "resourceId": parent_id,
                    "userId": user_id,
                    "authorName": None if user_id else data.authorName,
                    "parentId": thread_id,
                    "body": data.body,
                },
            )
            row["number"] = await self.numbers.allocate(row["id"])
            return (await self._hydrate([row]))[0]

    async def read(self, comment_id: str) -> Row | None:
        """Find a comment by its UUID, hydrating its author's public profile."""
        row = await self._find(comment_id)
        return (await self._hydrate([row]))[0] if row is not None else None

    async def read_numbered(self, number: int) -> Row | None:
        """Find a numbered comment by its published integer identity."""
        id_value = await self.numbers.comment_id(number)
        row = await self.read(id_value) if id_value is not None else None
        return {**row, "number": number} if row is not None else None

    async def _find(self, comment_id: str, *, lock: bool = False) -> Row | None:
        id_value = resource_id(comment_id)
        if id_value is None:
            return None
        find = self.store.find_one_for_update if lock else self.store.find_one
        return await find(_TABLE, id=id_value)

    async def by_resource(
        self,
        resource_type: str,
        parent_id: str,
        *,
        limit: int = 20,
        offset: int = 0,
        descending: bool = True,
    ) -> Row:
        """Page the top-level comments in the requested order."""
        return await self._page(
            limit,
            offset,
            descending,
            resourceType=resource_type,
            resourceId=parent_id,
            parentId=None,
        )

    async def replies(
        self,
        comment_id: str,
        *,
        limit: int = 20,
        offset: int = 0,
        descending: bool = False,
    ) -> Row:
        """Page the direct replies, oldest first by default."""
        id_value = resource_id(comment_id)
        if id_value is None:
            return {"data": [], "total": 0, "limit": limit, "offset": offset}
        return await self._page(limit, offset, descending, parentId=id_value)

    async def _page(
        self, limit: int, offset: int, descending: bool, **filters: object
    ) -> Row:
        rows = await self.store.find_many(
            _TABLE,
            order_by="createdAt",
            descending=descending,
            limit=limit,
            offset=offset,
            **filters,
        )
        numbers = await self.numbers.for_comments([row["id"] for row in rows])
        for row in rows:
            if row["id"] in numbers:
                row["number"] = numbers[row["id"]]
        return {
            "data": await self._hydrate(rows),
            "total": await self.store.count(_TABLE, **filters),
            "limit": limit,
            "offset": offset,
        }

    async def _hydrate(self, rows: list[Row]) -> list[Row]:
        if not self.author_profiles:
            return rows
        ids = tuple(dict.fromkeys(row["userId"] for row in rows if row["userId"]))
        if not ids:
            return rows
        try:
            async with self.store.transaction():
                profiles = await self.store.find_many(
                    "users",
                    {
                        "where": [{"field": "id", "operator": "in", "value": ids}],
                        "select": _PUBLIC_PROFILE_FIELDS,
                    },
                )
        except Exception:  # noqa: BLE001 - comments remain available without the optional user table.
            return rows
        authors = {profile["id"]: profile for profile in profiles}
        for row in rows:
            if row["userId"] in authors:
                row["author"] = authors[row["userId"]]
        return rows

    async def count(self, resource_type: str, parent_id: str) -> int:
        """Count both roots and replies belonging to a resource."""
        return await self.store.count(
            _TABLE, resourceType=resource_type, resourceId=parent_id
        )

    async def update(
        self, comment_id: str, user_id: str, data: CommentUpdate
    ) -> Row | None:
        """Change the body and edition times of an owned comment."""
        async with self.store.transaction():
            row = await self._find(comment_id, lock=True)
            if row is None or row["userId"] != user_id:
                return None
            previous = row["updatedAt"]
            if isinstance(previous, str):
                previous = datetime.fromisoformat(previous)
            now = datetime.now(UTC)
            updated = await self.store.update(
                _TABLE,
                {
                    "body": data.body,
                    "editedAt": now,
                    "updatedAt": max(now, previous + timedelta(milliseconds=1)),
                },
                id=row["id"],
                userId=user_id,
            )
            return (await self._hydrate([updated]))[0] if updated is not None else None

    async def delete(self, comment_id: str, user_id: str) -> bool:
        """Let the owner or a parent moderator delete a comment and its replies."""
        async with self.store.transaction():
            row = await self._find(comment_id, lock=True)
            if row is None:
                return False
            if row["userId"] != user_id:
                access = ResourceAccess(
                    row["resourceType"], row["resourceId"], "moderate", user_id
                )
                if not self.policies or not await self.policies.allows(access):
                    return False
            return bool(await self.store.delete(_TABLE, id=row["id"]))

    async def remove_parent(self, resource_type: str, parent_id: str) -> None:
        """Delete comments bound to a deleted resource."""
        await self.store.delete(
            _TABLE, resourceType=resource_type, resourceId=parent_id
        )
