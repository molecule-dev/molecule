"""Owner-scoped trash with restorable snapshots and retention."""

import json
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Annotated, TypedDict
from uuid import uuid4

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, JsonValue

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
    validation_input_type,
)
from molecule_api.js_values import js_decimal_prefix
from molecule_api.session import Session, Sessions, resource_id

_TABLE = "trashedItems"
_MAX_SAFE_INTEGER = 2**53 - 1
TRASH_PERMISSION_ACTION = "manage"
TRASH_PERMISSION_RESOURCE = "trash"
TRASH_ADMIN_PERMISSION = f"{TRASH_PERMISSION_RESOURCE}:{TRASH_PERMISSION_ACTION}"
type RestoreCallback = Callable[[JsonValue, Row], Awaitable[None]]


def is_trash_admin(session: Session | None) -> bool:
    """Check verified session claims for the opt-in trash administrator."""
    return bool(
        session and session.user_id and session.has_admin_claim(TRASH_ADMIN_PERMISSION)
    )


class TrashFilters(TypedDict, total=False):
    restoredAt: None
    purgedAt: None
    resourceType: str
    userId: str


class RestoreCallbacks:
    def __init__(self) -> None:
        self._callbacks: dict[str, RestoreCallback] = {}

    def register(self, resource_type: str, callback: RestoreCallback) -> None:
        self._callbacks[resource_type] = callback

    def get(self, resource_type: str) -> RestoreCallback | None:
        return self._callbacks.get(resource_type)

    def unregister(self, resource_type: str) -> bool:
        return self._callbacks.pop(resource_type, None) is not None

    def clear(self) -> None:
        self._callbacks.clear()


class Trash:
    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _row(self, row: Row) -> Row:
        value = row["snapshot"]
        return (
            {**row, "snapshot": json.loads(value)}
            if self._sqlite and isinstance(value, str)
            else row
        )

    async def capture(
        self,
        resource_type: str,
        parent_id: str,
        snapshot: JsonValue,
        *,
        user_id: str | None = None,
        reason: str | None = None,
        ttl_ms: int | None = None,
    ) -> Row:
        async with self.store.transaction():
            await self.store.lock_key(
                "molecule-trash:" + json.dumps([resource_type, parent_id])
            )
            stamp = datetime.now(UTC)
            if self._sqlite:
                # SQLite stores milliseconds. Keep repeated captures distinct within the same millisecond.
                stamp = stamp.replace(microsecond=stamp.microsecond // 1000 * 1000)
                recent = await self.store.find_many(
                    _TABLE,
                    resourceType=resource_type,
                    resourceId=parent_id,
                    order_by="trashedAt",
                    descending=True,
                    limit=1,
                )
                if recent:
                    previous = datetime.fromisoformat(recent[0]["trashedAt"])
                    stamp = max(stamp, previous + timedelta(milliseconds=1))
            try:
                expires = (
                    stamp + timedelta(milliseconds=ttl_ms)
                    if ttl_ms is not None and ttl_ms > 0
                    else None
                )
            except OverflowError:
                raise ApiError(
                    400,
                    "trash.error.validationFailed",
                    "Invalid trash retention period",
                ) from None
            cast = "" if self._sqlite else "::text::jsonb"
            result = await self.store.database.query(
                f"""INSERT INTO "trashedItems" ("id", "resourceType", "resourceId", "userId", "snapshot", "reason", "trashedAt", "expiresAt")
                    VALUES ($1, $2, $3, $4, $5{cast}, $6, $7, $8) RETURNING *""",
                [
                    str(uuid4()),
                    resource_type,
                    parent_id,
                    user_id,
                    json.dumps(snapshot, allow_nan=False),
                    reason,
                    stamp,
                    expires,
                ],
            )
            return self._row(result.rows[0])

    async def get_active(self, resource_type: str, parent_id: str) -> Row | None:
        records = await self.store.find_many(
            _TABLE,
            resourceType=resource_type,
            resourceId=parent_id,
            order_by="trashedAt",
            descending=True,
            limit=1,
            restoredAt=None,
            purgedAt=None,
        )
        return self._row(records[0]) if records else None

    async def get(self, trash_id: str) -> Row | None:
        row = await self.store.find_one(_TABLE, id=trash_id)
        return self._row(row) if row else None

    @staticmethod
    def _filters(
        resource_type: str | None, user_id: str | None, include_inactive: bool
    ) -> TrashFilters:
        fields: TrashFilters = (
            {} if include_inactive else {"restoredAt": None, "purgedAt": None}
        )
        if resource_type:
            fields["resourceType"] = resource_type
        if user_id:
            fields["userId"] = user_id
        return fields

    async def page(
        self,
        *,
        limit: int = 20,
        offset: int = 0,
        resource_type: str | None = None,
        user_id: str | None = None,
        include_inactive: bool = False,
    ) -> Row:
        where = self._filters(resource_type, user_id, include_inactive)
        rows = await self.store.find_many(
            _TABLE,
            order_by=(("trashedAt", True), "id"),
            limit=limit,
            offset=min(2**63 - 1, max(0, offset)),
            **where,
        )
        return {
            "data": [self._row(row) for row in rows],
            "total": await self.store.count(_TABLE, **where),
            "limit": limit,
            "offset": offset,
        }

    async def count(
        self,
        *,
        resource_type: str | None = None,
        user_id: str | None = None,
        include_inactive: bool = False,
    ) -> int:
        return await self.store.count(
            _TABLE, **self._filters(resource_type, user_id, include_inactive)
        )

    async def restore(
        self, trash_id: str, user_id: str | None, callback: RestoreCallback
    ) -> Row | None:
        async with self.store.transaction():
            target = await self.store.find_one_for_update(
                _TABLE,
                id=trash_id,
                restoredAt=None,
                purgedAt=None,
            )
            if target is None:
                return None
            record = self._row(target)
            await callback(record["snapshot"], record)
            updated = await self.store.update(
                _TABLE,
                {"restoredAt": datetime.now(UTC), "restoredBy": user_id},
                id=trash_id,
            )
            if updated is None:
                raise RuntimeError("Failed to update trash row after restore")
            return {"trashedItem": self._row(updated), "callbackSucceeded": True}

    async def purge(self, trash_id: str) -> Row | None:
        row = await self.store.update(
            _TABLE, {"purgedAt": datetime.now(UTC)}, id=trash_id, purgedAt=None
        )
        return self._row(row) if row else None

    async def purge_hard(self, trash_id: str) -> bool:
        return bool(await self.store.delete(_TABLE, id=trash_id))

    async def purge_expired(self, now: datetime | None = None) -> int:
        result = await self.store.database.query(
            """UPDATE "trashedItems" SET "purgedAt" = $1
               WHERE "expiresAt" <= $1 AND "restoredAt" IS NULL AND "purgedAt" IS NULL""",
            [now or datetime.now(UTC)],
        )
        return result.row_count or 0

    async def delete_parent(self, resource_type: str, parent_id: str) -> int:
        return await self.store.delete(
            _TABLE, resourceType=resource_type, resourceId=parent_id
        )


class RestoreTrashInput(BaseModel):
    model_config = ConfigDict(strict=True, allow_inf_nan=False)
    reason: str | None = Field(default=None, max_length=2000)


def _integral_number(value: object) -> object:
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


class TrashInput(RestoreTrashInput):
    snapshot: JsonValue
    ttlMs: (
        Annotated[
            int, Field(gt=0, le=_MAX_SAFE_INTEGER), BeforeValidator(_integral_number)
        ]
        | None
    ) = None


def _validation_messages(payload: object) -> list[str]:
    if not isinstance(payload, dict):
        return [
            f": Invalid input: expected object, received {validation_input_type(payload)}"
        ]
    issues = []
    if "snapshot" not in payload:
        issues.append("snapshot: Invalid input")
    reason = payload.get("reason")
    if isinstance(reason, str) and len(reason) > 2000:
        issues.append("reason: Too big: expected string to have <=2000 characters")
    elif reason is not None and not isinstance(reason, str):
        issues.append(
            f"reason: Invalid input: expected string, received {validation_input_type(reason)}"
        )
    ttl = payload.get("ttlMs")
    if isinstance(ttl, bool) or ttl is not None and not isinstance(ttl, (float, int)):
        issues.append(
            f"ttlMs: Invalid input: expected number, received {validation_input_type(ttl)}"
        )
    elif isinstance(ttl, float) and not ttl.is_integer():
        issues.append("ttlMs: Invalid input: expected int, received number")
    elif ttl is not None and ttl <= 0:
        issues.append("ttlMs: Too small: expected number to be >0")
    elif ttl is not None and ttl > _MAX_SAFE_INTEGER:
        issues.append(f"ttlMs: Too big: expected int to be <={_MAX_SAFE_INTEGER}")
    return issues


def _not_found() -> ApiError:
    return ApiError(404, "trash.error.notFound", "Trashed item not found")


class TrashRoutes:
    def __init__(
        self, trash: Trash, sessions: Sessions, callbacks: RestoreCallbacks
    ) -> None:
        self.trash, self.sessions, self.callbacks = trash, sessions, callbacks
        self._admin_grant = object()

    def router(self, *, admin_access: bool = False) -> APIRouter:
        router = APIRouter(
            dependencies=[Depends(self._grant_admin)] if admin_access else None
        )
        router.add_api_route(
            "/{resourceType}/{resourceId}/trash",
            self.capture,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route("/trash", self.list, methods=["GET"])
        router.add_api_route("/trash/count", self.count, methods=["GET"])
        router.add_api_route("/trash/{trashId}", self.read, methods=["GET"])
        router.add_api_route("/trash/{trashId}/restore", self.restore, methods=["POST"])
        router.add_api_route("/trash/{trashId}/purge", self.purge, methods=["POST"])
        return router

    async def _grant_admin(self, request: Request) -> None:
        session = await self.sessions.authenticate(request)
        if is_trash_admin(session):
            request.state.trash_admin = self._admin_grant

    def _is_admin(self, request: Request) -> bool:
        return getattr(request.state, "trash_admin", None) is self._admin_grant

    async def _authorized(self, request: Request, trash_id: str) -> tuple[Session, Row]:
        session = await self.sessions.authenticate(request)
        normalized = resource_id(trash_id)
        row = await self.trash.get(normalized) if normalized else None
        if not row or not (self._is_admin(request) or row["userId"] == session.user_id):
            raise _not_found()
        return session, row

    async def _query(
        self, request: Request
    ) -> tuple[str | None, str | None, bool] | None:
        session = await self.sessions.authenticate(request)
        query = request.query_params
        users = query.getlist("userId")
        requested = users[0] if len(users) == 1 else None
        selected = (
            resource_id(requested) if self._is_admin(request) else session.user_id
        )
        if requested and selected is None:
            return None
        resource_types = query.getlist("resourceType")
        include_inactive = query.getlist("includeInactive")
        return (
            resource_types[0] if len(resource_types) == 1 else None,
            selected,
            include_inactive in (["1"], ["true"]),
        )

    async def capture(
        self, resourceType: str, resourceId: str, request: Request
    ) -> Response:
        session = await self.sessions.authenticate(request)
        if len(resourceType) > 255 or len(resourceId) > 255:
            raise ApiError(
                400, "trash.error.missingResource", "Resource type and ID are required"
            )
        data = await parse_resource_input(
            request,
            TrashInput,
            validation_key="trash.error.validationFailed",
            message="Invalid trash snapshot",
            report_fields=_validation_messages,
        )
        with resource_operation("trash.error.trashFailed", "Failed to trash item"):
            row = await self.trash.capture(
                resourceType,
                resourceId,
                data.snapshot,
                user_id=session.user_id,
                reason=data.reason,
                ttl_ms=data.ttlMs,
            )
        return json_response(row, 201)

    async def list(self, request: Request) -> Response:
        query = await self._query(request)
        raw_limit = (
            js_decimal_prefix(",".join(request.query_params.getlist("limit"))) or 20
        )
        limit = min(500, max(1, raw_limit))
        offset = js_decimal_prefix(",".join(request.query_params.getlist("offset")))
        if query is None:
            return json_response(
                {"data": [], "total": 0, "limit": limit, "offset": offset}
            )
        resource_type, user_id, include_inactive = query
        with resource_operation(
            "trash.error.listFailed", "Failed to list trashed items"
        ):
            return json_response(
                await self.trash.page(
                    resource_type=resource_type,
                    user_id=user_id,
                    include_inactive=include_inactive,
                    limit=limit,
                    offset=offset,
                )
            )

    async def count(self, request: Request) -> Response:
        query = await self._query(request)
        if query is None:
            return json_response({"total": 0})
        resource_type, user_id, include_inactive = query
        with resource_operation(
            "trash.error.countFailed", "Failed to count trashed items"
        ):
            return json_response(
                {
                    "total": await self.trash.count(
                        resource_type=resource_type,
                        user_id=user_id,
                        include_inactive=include_inactive,
                    )
                }
            )

    async def read(self, trashId: str, request: Request) -> Response:
        with resource_operation(
            "trash.error.readFailed", "Failed to read trashed item"
        ):
            _, row = await self._authorized(request, trashId)
            return json_response(row)

    async def restore(self, trashId: str, request: Request) -> Response:
        session, row = await self._authorized(request, trashId)
        if row["restoredAt"] or row["purgedAt"]:
            raise ApiError(
                409,
                "trash.error.alreadyResolved",
                "Trashed item has already been restored or purged",
            )
        callback = self.callbacks.get(row["resourceType"])
        if callback is None:
            raise ApiError(
                501,
                "trash.error.noRestoreHandler",
                "No restore handler is registered for this resource type",
            )
        try:
            result = await self.trash.restore(row["id"], session.user_id, callback)
        except Exception as error:
            raise ApiError(
                500, "trash.error.restoreFailed", "Failed to restore trashed item"
            ) from error
        if result is None:
            raise _not_found()
        return json_response(result["trashedItem"])

    async def purge(self, trashId: str, request: Request) -> Response:
        with resource_operation(
            "trash.error.purgeFailed", "Failed to purge trashed item"
        ):
            _, row = await self._authorized(request, trashId)
            purged = await self.trash.purge(row["id"])
            if purged is None:
                raise _not_found()
            return json_response(purged)
