"""Append-only polymorphic snapshots and forward field diffs."""

import json
import re
from typing import NotRequired, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, ConfigDict, Field, JsonValue

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_pagination,
)
from molecule_api.resources.access import OwnershipResolvers, ResourceOwnership
from molecule_api.session import Session, Sessions, resource_id


class FieldChange(TypedDict):
    before: NotRequired[JsonValue]
    after: NotRequired[JsonValue]


type VersionChanges = dict[str, FieldChange]


def json_equal(first: JsonValue, second: JsonValue) -> bool:
    if isinstance(first, dict) and isinstance(second, dict):
        return first.keys() == second.keys() and all(
            json_equal(first[key], second[key]) for key in first
        )
    if isinstance(first, list) and isinstance(second, list):
        return len(first) == len(second) and all(
            json_equal(a, b) for a, b in zip(first, second, strict=True)
        )
    if type(first) in {float, int} and type(second) in {float, int}:
        return first == second
    return type(first) is type(second) and first == second


def diff_snapshots(before: JsonValue, after: JsonValue) -> VersionChanges:
    """Compare objects field by field and represent other values under `$value`."""
    if before is None:
        return (
            {key: {"after": value} for key, value in after.items()}
            if isinstance(after, dict)
            else {"$value": {"after": after}}
        )
    if not isinstance(before, dict) or not isinstance(after, dict):
        return (
            {}
            if json_equal(before, after)
            else {"$value": {"before": before, "after": after}}
        )
    changes: VersionChanges = {}
    for key in dict.fromkeys([*before, *after]):
        if key in before and key in after and json_equal(before[key], after[key]):
            continue
        field: FieldChange = {}
        if key in before:
            field["before"] = before[key]
        if key in after:
            field["after"] = after[key]
        changes[key] = field
    return changes


def _compare(a: Row, b: Row) -> Row | None:
    if (a["resourceType"], a["resourceId"]) != (b["resourceType"], b["resourceId"]):
        return None
    first, second = (a, b) if a["version"] <= b["version"] else (b, a)
    return {
        "from": first,
        "to": second,
        "changes": diff_snapshots(first["snapshot"], second["snapshot"]),
    }


class Versions:
    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _row(self, row: Row) -> Row:
        if not self._sqlite:
            return row
        return {
            **row,
            **{
                key: json.loads(row[key]) if isinstance(row[key], str) else row[key]
                for key in ("snapshot", "changes")
            },
        }

    async def create(
        self,
        resource_type: str,
        parent_id: str,
        snapshot: JsonValue,
        *,
        user_id: str | None = None,
        reason: str | None = None,
    ) -> Row:
        async with self.store.transaction():
            await self.store.lock_key(
                "molecule-version-history:" + json.dumps([resource_type, parent_id])
            )
            latest = await self.get_latest(resource_type, parent_id)
            version = latest["version"] + 1 if latest else 1
            changes = (
                json.dumps(
                    diff_snapshots(latest["snapshot"], snapshot), allow_nan=False
                )
                if latest
                else None
            )
            cast = "" if self._sqlite else "::text::jsonb"
            result = await self.store.database.query(
                f"""INSERT INTO "versions" ("id", "resourceType", "resourceId", "version", "userId", "snapshot", "changes", "reason")
                    VALUES ($1, $2, $3, $4, $5, $6{cast}, $7{cast}, $8) RETURNING *""",
                [
                    str(uuid4()),
                    resource_type,
                    parent_id,
                    version,
                    user_id,
                    json.dumps(snapshot, allow_nan=False),
                    changes,
                    reason,
                ],
            )
            return self._row(result.rows[0])

    async def get_latest(self, resource_type: str, parent_id: str) -> Row | None:
        rows = await self.store.find_many(
            "versions",
            resourceType=resource_type,
            resourceId=parent_id,
            order_by="version",
            descending=True,
            limit=1,
        )
        return self._row(rows[0]) if rows else None

    async def get(self, resource_type: str, parent_id: str, version: int) -> Row | None:
        row = await self.store.find_one(
            "versions",
            resourceType=resource_type,
            resourceId=parent_id,
            version=version,
        )
        return self._row(row) if row else None

    async def get_by_id(self, version_id: str) -> Row | None:
        row = await self.store.find_one("versions", id=version_id)
        return self._row(row) if row else None

    async def page(
        self, resource_type: str, parent_id: str, *, limit: int = 20, offset: int = 0
    ) -> Row:
        data = await self.store.find_many(
            "versions",
            resourceType=resource_type,
            resourceId=parent_id,
            order_by="version",
            descending=True,
            limit=limit,
            offset=offset,
        )
        return {
            "data": [self._row(row) for row in data],
            "total": await self.count(resource_type, parent_id),
            "limit": limit,
            "offset": offset,
        }

    async def count(self, resource_type: str, parent_id: str) -> int:
        return await self.store.count(
            "versions", resourceType=resource_type, resourceId=parent_id
        )

    async def diff(self, first_id: str, second_id: str) -> Row | None:
        a, b = await self.get_by_id(first_id), await self.get_by_id(second_id)
        return _compare(a, b) if a and b else None

    async def restore(
        self, version_id: str, user_id: str | None, reason: str | None = None
    ) -> Row | None:
        version = await self.get_by_id(version_id)
        if not version:
            return None
        return await self.restore_snapshot(version, user_id, reason)

    async def restore_snapshot(
        self, version: Row, user_id: str | None, reason: str | None
    ) -> Row:
        return await self.create(
            version["resourceType"],
            version["resourceId"],
            version["snapshot"],
            user_id=user_id,
            reason=reason
            if reason is not None
            else f"Restored from version {version['version']}",
        )

    async def delete_parent(self, resource_type: str, parent_id: str) -> int:
        return await self.store.delete(
            "versions", resourceType=resource_type, resourceId=parent_id
        )


class RestoreInput(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    reason: str | None = Field(default=None, max_length=2000)


class VersionInput(RestoreInput):
    snapshot: JsonValue


def _not_found() -> ApiError:
    return ApiError(404, "versionHistory.error.notFound", "Version not found")


class VersionRoutes:
    def __init__(
        self, versions: Versions, sessions: Sessions, owners: OwnershipResolvers
    ) -> None:
        self.versions, self.sessions, self.owners = versions, sessions, owners
        self._admin_grant = object()

    def router(self, *, admin_access: bool = False) -> APIRouter:
        router = APIRouter(
            dependencies=[Depends(self._grant_admin)] if admin_access else None
        )
        base = "/{resourceType}/{resourceId}/versions"
        router.add_api_route(base, self.create, methods=["POST"], status_code=201)
        router.add_api_route(base, self.list, methods=["GET"])
        router.add_api_route(base + "/count", self.count, methods=["GET"])
        router.add_api_route(base + "/{version}", self.read_number, methods=["GET"])
        router.add_api_route("/versions/{versionId}", self.read, methods=["GET"])
        router.add_api_route(
            "/versions/{versionId}/restore",
            self.restore,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/versions/{fromVersionId}/diff/{toVersionId}", self.diff, methods=["GET"]
        )
        return router

    async def _grant_admin(self, request: Request) -> None:
        session = await self.sessions.authenticate(request)
        if session.has_admin_claim("versionHistory:manage"):
            request.state.version_history_admin = self._admin_grant

    async def _allows(
        self, request: Request, session: Session, resource_type: str, parent_id: str
    ) -> bool:
        if len(resource_type) > 255 or len(parent_id) > 255:
            return False
        if getattr(request.state, "version_history_admin", None) is self._admin_grant:
            return True
        return await self.owners.allows(
            ResourceOwnership(resource_type, parent_id, session.user_id)
        )

    async def _parent(
        self, request: Request, resource_type: str, parent_id: str
    ) -> Session:
        session = await self.sessions.authenticate(request)
        if not await self._allows(request, session, resource_type, parent_id):
            raise _not_found()
        return session

    async def _row(self, version_id: str) -> Row | None:
        normalized = resource_id(version_id)
        return await self.versions.get_by_id(normalized) if normalized else None

    async def _authorized(
        self, request: Request, version_id: str
    ) -> tuple[Session, Row]:
        session = await self.sessions.authenticate(request)
        row = await self._row(version_id)
        if not row or not await self._allows(
            request, session, row["resourceType"], row["resourceId"]
        ):
            raise _not_found()
        return session, row

    async def create(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        session = await self._parent(request, resourceType, resourceId)
        payload = await parse_resource_input(
            request,
            VersionInput,
            validation_key="versionHistory.error.validationFailed",
            message="Invalid snapshot",
        )
        return json_response(
            await self.versions.create(
                resourceType,
                resourceId,
                payload.snapshot,
                user_id=session.user_id,
                reason=payload.reason,
            ),
            201,
        )

    async def list(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        await self._parent(request, resourceType, resourceId)
        return json_response(
            await self.versions.page(
                resourceType, resourceId, **resource_pagination(request)
            )
        )

    async def count(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        await self._parent(request, resourceType, resourceId)
        return json_response(
            {"count": await self.versions.count(resourceType, resourceId)}
        )

    async def read_number(
        self, resourceType: str, resourceId: str, version: str, request: Request
    ) -> Response:
        await self._parent(request, resourceType, resourceId)
        match = re.match(r"[+-]?[0-9]+", version.lstrip())
        number = int(match[0][:20]) if match is not None else 0
        if number < 1:
            raise ApiError(
                400,
                "versionHistory.error.invalidVersion",
                "Version number must be a positive integer",
            )
        row = (
            await self.versions.get(resourceType, resourceId, number)
            if number <= 2**31 - 1
            else None
        )
        if not row:
            raise _not_found()
        return json_response(row)

    async def read(self, versionId: str, request: Request) -> Response:
        _, row = await self._authorized(request, versionId)
        return json_response(row)

    async def restore(self, versionId: str, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        body = (await request.body()).strip()
        data = (
            await parse_resource_input(
                request,
                RestoreInput,
                validation_key="versionHistory.error.validationFailed",
                message="Invalid restore reason",
            )
            if body and body != b"null"
            else RestoreInput()
        )
        row = await self._row(versionId)
        if not row or not await self._allows(
            request, session, row["resourceType"], row["resourceId"]
        ):
            raise _not_found()
        return json_response(
            await self.versions.restore_snapshot(row, session.user_id, data.reason), 201
        )

    async def diff(
        self, fromVersionId: str, toVersionId: str, request: Request
    ) -> Response:
        session = await self.sessions.authenticate(request)
        a, b = await self._row(fromVersionId), await self._row(toVersionId)
        if (
            a
            and b
            and await self._allows(request, session, a["resourceType"], a["resourceId"])
        ):
            result = _compare(a, b)
            if result:
                return json_response(result)
        raise ApiError(
            404,
            "versionHistory.error.diffNotFound",
            "Versions not found or belong to different resources",
        )
