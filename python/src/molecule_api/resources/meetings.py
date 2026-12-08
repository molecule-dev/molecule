"""Owner-scoped meetings, transcripts, and meeting action items."""

import json
import math
import re
from datetime import UTC, date, datetime
from typing import Annotated, Literal, NotRequired, TypedDict, cast
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator
from pydantic_core import PydanticCustomError

from molecule_api.database import DataStore, Row
from molecule_api.http import json_response, validation_input_type
from molecule_api.i18n import I18n
from molecule_api.request_validation import validate_body
from molecule_api.session import Sessions, resource_id

_MEETINGS = "meetings"
_ITEMS = "meeting_action_items"
_TIMESTAMPS = ("scheduled_at", "started_at", "ended_at", "created_at", "updated_at")
type MeetingStatus = Literal["scheduled", "in_progress", "completed", "cancelled"]
Title = Annotated[str, StringConstraints(min_length=1, max_length=255)]
Description = Annotated[str, StringConstraints(min_length=1, max_length=2000)]


class MeetingFilters(TypedDict):
    owner_id: str
    status: NotRequired[str]


def _instant(value: datetime | str) -> datetime:
    stamp = datetime.fromisoformat(value) if isinstance(value, str) else value
    return stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)


class Attendee(BaseModel):
    name: Annotated[str, StringConstraints(min_length=1)]
    email: str | None = None

    @field_validator("email", mode="before")
    @classmethod
    def valid_email(cls, value: object) -> str:
        if not isinstance(value, str):
            raise PydanticCustomError(
                "invalid_type",
                f"Invalid input: expected string, received {validation_input_type(value)}",
            )
        if not re.fullmatch(
            r"(?!\.)(?!.*\.\.)([A-Za-z0-9_'+.\-]*)[A-Za-z0-9_+\-]@"
            r"([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}",
            value,
        ):
            raise PydanticCustomError("invalid_format", "Invalid email address")
        return value


class MeetingFields(BaseModel):
    title: Title | None = None
    description: Annotated[str, StringConstraints(max_length=2000)] | None = None
    scheduled_at: datetime | None = None
    attendees: list[Attendee] | None = None

    @field_validator("title", "attendees", mode="before")
    @classmethod
    def required_if_supplied(cls, value: object) -> object:
        if value is None:
            raise ValueError("This field cannot be null")
        return value

    @field_validator("scheduled_at", mode="before")
    @classmethod
    def parse_timestamp(cls, value: object) -> datetime | None:
        if value is None:
            return None
        if not isinstance(value, (str, datetime)):
            raise ValueError("Expected an ISO timestamp")  # noqa: TRY004 - Input validation.
        return _instant(value)


class MeetingCreate(MeetingFields):
    title: Title


class MeetingPatch(MeetingFields):
    status: MeetingStatus | None = None
    started_at: datetime | None = None
    ended_at: datetime | None = None
    recording_url: str | None = None
    transcript: str | None = None
    summary: str | None = None

    @field_validator("started_at", "ended_at", mode="before")
    @classmethod
    def parse_other_timestamps(cls, value: object) -> datetime | None:
        return cls.parse_timestamp(value)

    @field_validator("status", mode="before")
    @classmethod
    def status_required_if_supplied(cls, value: object) -> object:
        return cls.required_if_supplied(value)

    @field_validator("recording_url")
    @classmethod
    def valid_url(cls, value: str | None) -> str | None:
        if value is not None:
            parsed = urlsplit(value)
            if not parsed.scheme or (
                parsed.scheme in {"http", "https", "ftp"} and not parsed.hostname
            ):
                raise ValueError("Expected an absolute recording URL")
        return value


class ActionItemFields(BaseModel):
    description: Description | None = None
    assignee: Annotated[str, StringConstraints(max_length=255)] | None = None
    due_date: date | None = None
    source_excerpt: str | None = None

    @field_validator("description", mode="before")
    @classmethod
    def required_if_supplied(cls, value: object) -> object:
        return MeetingFields.required_if_supplied(value)

    @field_validator("due_date", mode="before")
    @classmethod
    def parse_date(cls, value: object) -> date | None:
        if value is None or isinstance(value, date):
            return value
        if not isinstance(value, str):
            raise ValueError("Expected a calendar date")  # noqa: TRY004 - Input validation.
        return date.fromisoformat(value)


class ActionItemCreate(ActionItemFields):
    description: Description


class ActionItemPatch(ActionItemFields):
    is_completed: Annotated[bool, Field(strict=True)] | None = None

    @field_validator("is_completed", mode="before")
    @classmethod
    def completed_required_if_supplied(cls, value: object) -> object:
        return cls.required_if_supplied(value)


_validate_create = validate_body(MeetingCreate)
_validate_update = validate_body(MeetingPatch)
_validate_create_item = validate_body(ActionItemCreate)
_validate_update_item = validate_body(ActionItemPatch)


def _serialize(row: Row) -> Row:
    result = row.copy()
    for field in _TIMESTAMPS:
        if isinstance(result.get(field), (str, datetime)):
            result[field] = _instant(result[field])
    if isinstance(result.get("attendees"), str):
        # SQLite stores the JSON array as text and PostgreSQL returns an array.
        try:
            attendees = json.loads(result["attendees"])
        except ValueError:
            attendees = None
        result["attendees"] = attendees if isinstance(attendees, list) else []
    if "is_completed" in result:
        result["is_completed"] = bool(result["is_completed"])
    return result


class Meetings:
    def __init__(self, store: DataStore) -> None:
        self._store = store

    async def list_meetings_for_owner(
        self, owner: str, *, status: str | None = None, page: int = 1, limit: int = 50
    ) -> Row:
        filters: MeetingFilters = {"owner_id": owner}
        if status:
            filters["status"] = status
        async with self._store.transaction():
            rows = await self._store.find_many(
                _MEETINGS,
                order_by="scheduled_at",
                descending=True,
                limit=limit,
                offset=(page - 1) * limit,
                **filters,
            )
            total = await self._store.count(_MEETINGS, **filters)
        return {"data": [_serialize(row) for row in rows], "total": total}

    async def get_meeting_for_owner(self, meeting_id: str, owner: str) -> Row | None:
        identifier = resource_id(meeting_id)
        if identifier is None:
            return None
        row = await self._store.find_one(_MEETINGS, id=identifier, owner_id=owner)
        return _serialize(row) if row else None

    async def create_meeting_for_owner(self, owner: str, data: MeetingCreate) -> Row:
        fields = data.model_dump(exclude_unset=True)
        if "attendees" in fields:
            fields["attendees"] = [
                attendee.model_dump(exclude_none=True)
                for attendee in data.attendees or []
            ]
        row = await self._store.create(
            _MEETINGS,
            {
                "id": str(uuid4()),
                "owner_id": owner,
                **fields,
                "status": "scheduled" if data.scheduled_at else "completed",
            },
        )
        return _serialize(row)

    async def update_meeting_for_owner(
        self, meeting_id: str, owner: str, patch: MeetingPatch
    ) -> Row | None:
        identifier = resource_id(meeting_id)
        if identifier is None:
            return None
        updates = patch.model_dump(exclude_unset=True)
        if "attendees" in updates:
            updates["attendees"] = [
                attendee.model_dump(exclude_none=True)
                for attendee in patch.attendees or []
            ]
        async with self._store.transaction():
            row = await self._store.find_one_for_update(
                _MEETINGS, id=identifier, owner_id=owner
            )
            if row is None:
                return None
            start = updates.get("started_at") or row["started_at"]
            end = updates.get("ended_at") or row["ended_at"]
            if start is not None and end is not None:
                seconds = (_instant(end) - _instant(start)).total_seconds()
                if seconds > 0:
                    updates["duration_seconds"] = math.floor(seconds + 0.5)
            updated = await self._store.update(
                _MEETINGS, updates, id=identifier, owner_id=owner
            )
            return _serialize(updated) if updated else None

    async def delete_meeting_for_owner(self, meeting_id: str, owner: str) -> bool:
        identifier = resource_id(meeting_id)
        return bool(
            identifier
            and await self._store.delete(_MEETINGS, id=identifier, owner_id=owner)
        )

    async def list_action_items(self, meeting_id: str, owner: str) -> list[Row] | None:
        if not (parent := await self.get_meeting_for_owner(meeting_id, owner)):
            return None
        rows = await self._store.find_many(
            _ITEMS, meeting_id=parent["id"], order_by="created_at", limit=None
        )
        return [_serialize(row) for row in rows]

    async def create_action_item(
        self, meeting_id: str, owner: str, data: ActionItemCreate
    ) -> Row | None:
        identifier = resource_id(meeting_id)
        if identifier is None:
            return None
        async with self._store.transaction():
            parent = await self._store.find_one_for_update(
                _MEETINGS, id=identifier, owner_id=owner
            )
            if parent is None:
                return None
            fields = data.model_dump(exclude_unset=True)
            if (
                data.due_date
                and getattr(self._store.database, "provider", None) == "sqlite"
            ):
                fields["due_date"] = data.due_date.isoformat()
            row = await self._store.create(
                _ITEMS, {"id": str(uuid4()), "meeting_id": identifier, **fields}
            )
            return _serialize(row)

    async def update_action_item(
        self, item_id: str, meeting_id: str, owner: str, patch: ActionItemPatch
    ) -> Row | None:
        identifier = resource_id(item_id)
        if identifier is None or not (
            parent := await self.get_meeting_for_owner(meeting_id, owner)
        ):
            return None
        fields = patch.model_dump(exclude_unset=True)
        if (
            patch.due_date
            and getattr(self._store.database, "provider", None) == "sqlite"
        ):
            fields["due_date"] = patch.due_date.isoformat()
        row = await self._store.update(
            _ITEMS, fields, id=identifier, meeting_id=parent["id"]
        )
        return _serialize(row) if row else None

    async def delete_action_item(
        self, item_id: str, meeting_id: str, owner: str
    ) -> bool:
        identifier = resource_id(item_id)
        if identifier is None or not (
            parent := await self.get_meeting_for_owner(meeting_id, owner)
        ):
            return False
        return bool(
            await self._store.delete(_ITEMS, id=identifier, meeting_id=parent["id"])
        )


def _page(value: str | None, default: int, maximum: int) -> int:
    try:
        return min(maximum, max(1, int(value))) if value else default
    except ValueError:
        return default


class MeetingRoutes:
    def __init__(self, meetings: Meetings, sessions: Sessions, locale: I18n) -> None:
        self._meetings = meetings
        self._sessions = sessions
        self._locale = locale

    def _missing(self, *, item: bool = False) -> Response:
        key, message = (
            ("actionItem.notFound", "Action item not found")
            if item
            else ("meeting.notFound", "Meeting not found")
        )
        return json_response(
            {"error": self._locale.translate(key, default=message)}, 404
        )

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/meetings")
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/{meeting_id}", self.read, methods=["GET"])
        router.add_api_route("/{meeting_id}", self.update, methods=["PUT"])
        router.add_api_route(
            "/{meeting_id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/{meeting_id}/action-items", self.list_items, methods=["GET"]
        )
        router.add_api_route(
            "/{meeting_id}/action-items",
            self.create_item,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/{meeting_id}/action-items/{item_id}", self.update_item, methods=["PUT"]
        )
        router.add_api_route(
            "/{meeting_id}/action-items/{item_id}",
            self.delete_item,
            methods=["DELETE"],
            status_code=204,
        )
        return router

    async def _owner(self, request: Request) -> str:
        return (await self._sessions.authenticate(request)).user_id

    async def list(self, request: Request) -> Response:
        owner = await self._owner(request)
        params = request.query_params
        rows = await self._meetings.list_meetings_for_owner(
            owner,
            status=params.get("status"),
            page=_page(params.get("page"), 1, 2**22),
            limit=_page(params.get("limit"), 50, 500),
        )
        return json_response(rows)

    async def create(self, request: Request) -> Response:
        data = cast(MeetingCreate, (await _validate_create(request)).body)
        owner = await self._owner(request)
        return json_response(
            await self._meetings.create_meeting_for_owner(owner, data), 201
        )

    async def read(self, request: Request, meeting_id: str) -> Response:
        row = await self._meetings.get_meeting_for_owner(
            meeting_id, await self._owner(request)
        )
        return json_response(row) if row is not None else self._missing()

    async def update(self, request: Request, meeting_id: str) -> Response:
        patch = cast(MeetingPatch, (await _validate_update(request)).body)
        owner = await self._owner(request)
        row = await self._meetings.update_meeting_for_owner(meeting_id, owner, patch)
        return json_response(row) if row is not None else self._missing()

    async def delete(self, request: Request, meeting_id: str) -> Response:
        deleted = await self._meetings.delete_meeting_for_owner(
            meeting_id, await self._owner(request)
        )
        return Response(status_code=204) if deleted else self._missing()

    async def list_items(self, request: Request, meeting_id: str) -> Response:
        rows = await self._meetings.list_action_items(
            meeting_id, await self._owner(request)
        )
        return json_response(rows) if rows is not None else self._missing()

    async def create_item(self, request: Request, meeting_id: str) -> Response:
        data = cast(ActionItemCreate, (await _validate_create_item(request)).body)
        owner = await self._owner(request)
        row = await self._meetings.create_action_item(meeting_id, owner, data)
        return json_response(row, 201) if row is not None else self._missing()

    async def update_item(
        self, request: Request, meeting_id: str, item_id: str
    ) -> Response:
        patch = cast(ActionItemPatch, (await _validate_update_item(request)).body)
        owner = await self._owner(request)
        row = await self._meetings.update_action_item(item_id, meeting_id, owner, patch)
        return json_response(row) if row is not None else self._missing(item=True)

    async def delete_item(
        self, request: Request, meeting_id: str, item_id: str
    ) -> Response:
        deleted = await self._meetings.delete_action_item(
            item_id, meeting_id, await self._owner(request)
        )
        return Response(status_code=204) if deleted else self._missing(item=True)
