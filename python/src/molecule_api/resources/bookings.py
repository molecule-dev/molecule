"""Authenticated bookings with transactional overlap checks."""

import json
import re
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints

from molecule_api.database import DataStore, Row, json_object
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.session import Sessions, resource_id

_TABLE = "bookings"
_TRANSITIONS = {
    "pending": {"confirmed", "cancelled"},
    "confirmed": {"completed", "cancelled", "no-show"},
    "cancelled": set(),
    "completed": set(),
    "no-show": set(),
}
_ACTIONS = {
    "cancelled": ("cannotCancel", "cancelled"),
    "completed": ("cannotComplete", "completed"),
    "confirmed": ("cannotConfirm", "confirmed"),
}
Duration = Annotated[int, Field(strict=True, ge=1, le=2**31 - 1)]
RequiredText = Annotated[str, StringConstraints(min_length=1)]


class BookingInput(BaseModel):
    resourceType: RequiredText
    resourceId: RequiredText
    startTime: RequiredText
    duration: int = Field(strict=True)
    notes: str | None = None
    metadata: dict[str, object] | None = None


class RescheduleInput(BaseModel):
    startTime: RequiredText
    duration: Duration | None = None


class CancellationInput(BaseModel):
    reason: str | None = None


def _stamp(value: str | datetime) -> datetime:
    try:
        stamp = datetime.fromisoformat(value) if isinstance(value, str) else value
        stamp = stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)
        return stamp.replace(microsecond=stamp.microsecond // 1000 * 1000)
    except (OverflowError, ValueError):
        raise ApiError(
            400, "booking.error.invalidDate", "Invalid booking date"
        ) from None


def _end_time(start: datetime, duration: int) -> datetime:
    if duration < 1:
        raise ApiError(
            400, "booking.error.invalidDuration", "Duration must be at least 1 minute"
        )
    if duration <= 2**31 - 1:
        try:
            return start + timedelta(minutes=duration)
        except OverflowError:
            pass
    raise ApiError(
        400,
        "booking.error.invalidDuration",
        "Duration must be a valid number of minutes",
    )


def _booking(row: Row) -> Row:
    result = dict(row)
    for key in ("startTime", "endTime", "createdAt", "updatedAt"):
        result[key] = _stamp(row[key])
    if not result["notes"]:
        del result["notes"]
    raw = result.pop("metadata")
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = None
    if isinstance(raw, dict):
        result["metadata"] = raw
    return result


def _query_int(value: str | None, default: int) -> int:
    digits = re.match(r"[+-]?[0-9]+", (value or "").lstrip())
    return (int(digits[0][:22]) or default) if digits else default


class Bookings:
    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _time(self, expression: str) -> str:
        # Existing SQLite rows may contain offsets or SQL's space-separated timestamp.
        return f"julianday({expression})" if self._sqlite else expression

    async def _row(self, booking_id: str, user_id: str, *, lock: bool = False) -> Row:
        identifier = resource_id(booking_id)
        reader = self.store.find_one_for_update if lock else self.store.find_one
        row = await reader(_TABLE, id=identifier) if identifier else None
        if row is None:
            raise ApiError(404, "booking.error.notFound", "Booking not found")
        if row["userId"] != user_id:
            raise ApiError(
                403, "booking.error.forbidden", "You do not have access to this booking"
            )
        return row

    async def _resource_lock(self, resource_type: str, resource_id: str) -> None:
        await self.store.lock_key(f"booking:{json.dumps([resource_type, resource_id])}")

    async def _overlaps(
        self, resource_type: str, resource_id: str, start: datetime, end: datetime
    ) -> list[Row]:
        start_column, end_column = self._time('"startTime"'), self._time('"endTime"')
        result = await self.store.database.query(
            'SELECT "id", "startTime", "endTime" FROM "bookings" '
            'WHERE "resourceType" = $1 AND "resourceId" = $2 AND "status" <> \'cancelled\' '
            f"AND {start_column} < {self._time('$3')} "
            f"AND {end_column} > {self._time('$4')}",
            (resource_type, resource_id, end, start),
        )
        return result.rows

    async def _require_available(
        self,
        resource_type: str,
        resource_id: str,
        start: datetime,
        end: datetime,
        *,
        exclude: str | None = None,
    ) -> None:
        if any(
            row["id"] != exclude
            for row in await self._overlaps(resource_type, resource_id, start, end)
        ):
            raise ApiError(
                409,
                "booking.error.conflict",
                "The requested time slot is not available",
            )

    async def get(self, booking_id: str, user_id: str) -> Row:
        return _booking(await self._row(booking_id, user_id))

    async def list_for_user(
        self,
        user_id: str,
        *,
        status: str | None,
        start: str | None,
        end: str | None,
        page: int,
        limit: int,
    ) -> Row:
        filters = ['"userId" = $1']
        values: list[object] = [user_id]
        if status in _TRANSITIONS:
            values.append(status)
            filters.append(f'"status" = ${len(values)}')
        time_column = self._time('"startTime"')
        for timestamp, operator in ((start, ">="), (end, "<=")):
            if timestamp:
                values.append(_stamp(timestamp))
                filters.append(
                    f"{time_column} {operator} {self._time(f'${len(values)}')}"
                )
        where = " AND ".join(filters)
        count = await self.store.database.query(
            f'SELECT COUNT(*) AS total FROM "bookings" WHERE {where}', values
        )
        rows = await self.store.database.query(
            f'SELECT * FROM "bookings" WHERE {where} ORDER BY {time_column} DESC, "id" '
            f"LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}",
            (*values, limit, (page - 1) * limit),
        )
        return {
            "data": [_booking(row) for row in rows.rows],
            "total": count.rows[0]["total"],
            "page": page,
            "limit": limit,
        }

    async def availability(
        self, resource_type: str, resource_id: str, day: str, duration: int
    ) -> list[Row]:
        midnight = _stamp(day).replace(hour=0, minute=0, second=0, microsecond=0)
        opening = midnight.replace(hour=8)
        last_end = _end_time(midnight.replace(hour=19), duration)
        rows = await self._overlaps(resource_type, resource_id, opening, last_end)
        occupied = [(_stamp(row["startTime"]), _stamp(row["endTime"])) for row in rows]
        slots = []
        for hour in range(8, 20):
            start = midnight.replace(hour=hour)
            end = _end_time(start, duration)
            slots.append(
                {
                    "startTime": start,
                    "endTime": end,
                    "available": not any(
                        start < booked_end and end > booked_start
                        for booked_start, booked_end in occupied
                    ),
                }
            )
        return slots

    async def create(self, user_id: str, body: BookingInput) -> Row:
        start = _stamp(body.startTime)
        end = _end_time(start, body.duration)
        async with self.store.transaction():
            await self._resource_lock(body.resourceType, body.resourceId)
            await self._require_available(
                body.resourceType, body.resourceId, start, end
            )
            row = await self.store.create(
                _TABLE,
                {
                    **body.model_dump(),
                    "userId": user_id,
                    "startTime": start,
                    "endTime": end,
                },
            )
        return _booking(row)

    async def reschedule(
        self, booking_id: str, user_id: str, body: RescheduleInput
    ) -> Row:
        async with self.store.transaction():
            row = await self._row(booking_id, user_id, lock=True)
            if row["status"] not in {"pending", "confirmed"}:
                raise ApiError(
                    409,
                    "booking.error.cannotReschedule",
                    f"Booking cannot be rescheduled from '{row['status']}' status",
                )
            await self._resource_lock(row["resourceType"], row["resourceId"])
            start = _stamp(body.startTime)
            duration = body.duration if body.duration is not None else row["duration"]
            end = _end_time(start, duration)
            await self._require_available(
                row["resourceType"], row["resourceId"], start, end, exclude=row["id"]
            )
            updated = await self.store.update(
                _TABLE,
                {
                    "startTime": start,
                    "endTime": end,
                    "duration": duration,
                    "updatedAt": datetime.now(UTC),
                },
                id=row["id"],
            )
        assert updated is not None
        return _booking(updated)

    async def transition(
        self,
        booking_id: str,
        user_id: str,
        status: Literal["cancelled", "confirmed", "completed"],
        *,
        reason: str | None = None,
    ) -> Row:
        async with self.store.transaction():
            row = await self._row(booking_id, user_id, lock=True)
            if status not in _TRANSITIONS.get(row["status"], ()):
                key, action = _ACTIONS[status]
                raise ApiError(
                    409,
                    f"booking.error.{key}",
                    f"Booking cannot be {action} from '{row['status']}' status",
                )
            changes: Row = {"status": status, "updatedAt": datetime.now(UTC)}
            if status == "cancelled":
                await self._resource_lock(row["resourceType"], row["resourceId"])
                metadata = dict(json_object(row["metadata"]))
                if reason:
                    metadata["cancellationReason"] = reason
                changes["metadata"] = metadata or None
            updated = await self.store.update(_TABLE, changes, id=row["id"])
        assert updated is not None
        return _booking(updated)


class BookingRoutes:
    def __init__(self, bookings: Bookings, sessions: Sessions) -> None:
        self.bookings, self.sessions = bookings, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/bookings")
        router.add_api_route(
            "/availability/{resourceType}/{resourceId}",
            self.availability,
            methods=["GET"],
        )
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{id}", self.get, methods=["GET"])
        router.add_api_route("/{id}/cancel", self.cancel, methods=["POST"])
        router.add_api_route("/{id}/reschedule", self.reschedule, methods=["PUT"])
        router.add_api_route("/{id}/confirm", self.confirm, methods=["POST"])
        router.add_api_route("/{id}/complete", self.complete, methods=["POST"])
        return router

    async def availability(
        self, request: Request, resourceType: str, resourceId: str
    ) -> Response:
        await self.sessions.authenticate(request)
        query = request.query_params
        if not (day := query.get("date")):
            raise ApiError(
                400, "booking.error.dateRequired", 'Query parameter "date" is required'
            )
        duration = _query_int(query.get("duration"), 60)
        return json_response(
            await self.bookings.availability(
                resourceType, resourceId, day, duration if duration > 0 else 60
            )
        )

    async def list(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        query = request.query_params
        return json_response(
            await self.bookings.list_for_user(
                user,
                status=query.get("status"),
                start=query.get("from"),
                end=query.get("to"),
                page=max(1, min(2**31 - 1, _query_int(query.get("page"), 1))),
                limit=min(100, max(1, _query_int(query.get("limit"), 20))),
            )
        )

    async def create(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            BookingInput,
            validation_key="booking.error.fieldsRequired",
            message="resourceType, resourceId, startTime, and duration are required",
        )
        return json_response(await self.bookings.create(user, body), 201)

    async def get(self, request: Request, id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        return json_response(await self.bookings.get(id, user))

    async def cancel(self, request: Request, id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = (
            await parse_resource_input(
                request,
                CancellationInput,
                validation_key="booking.error.invalidCancellation",
                message="Invalid cancellation",
            )
            if await request.body()
            else CancellationInput()
        )
        return json_response(
            await self.bookings.transition(id, user, "cancelled", reason=body.reason)
        )

    async def reschedule(self, request: Request, id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            RescheduleInput,
            validation_key="booking.error.startTimeRequired",
            message="startTime is required for rescheduling",
        )
        return json_response(await self.bookings.reschedule(id, user, body))

    async def confirm(self, request: Request, id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        return json_response(await self.bookings.transition(id, user, "confirmed"))

    async def complete(self, request: Request, id: str) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        return json_response(await self.bookings.transition(id, user, "completed"))
