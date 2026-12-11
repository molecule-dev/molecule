"""Bookable event types, recurring availability rules, and UTC slots."""

import json
import math
import re
from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Literal, Self, TypedDict, cast

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    Field,
    JsonValue,
    RootModel,
    StringConstraints,
    ValidationInfo,
    field_validator,
    model_validator,
)
from pydantic_core import PydanticCustomError

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row
from molecule_api.http import json_response, validation_input_type
from molecule_api.i18n import I18n
from molecule_api.js_values import js_string
from molecule_api.request_validation import (
    RequestValidationError,
    ValidateOptions,
    validate_body,
)
from molecule_api.session import Sessions, resource_id

_EVENTS = "event_types"
_RULES = "availability_rules"
_CALENDAR_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_NULLABLE = {"description", "location_value", "max_per_day", "color"}
LOCATION_KINDS = ("video", "phone", "in_person", "custom")
SLUG_PATTERN = re.compile(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?")
EventName = Annotated[str, StringConstraints(min_length=1, max_length=120)]
EventSlug = Annotated[str, StringConstraints(min_length=1, max_length=80)]


def _number(value: object) -> int:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        raise PydanticCustomError(
            "invalid_type",
            f"Invalid input: expected number, received {validation_input_type(value)}",
        )
    if isinstance(value, float):
        if not math.isfinite(value):
            raise PydanticCustomError(
                "invalid_type",
                f"Invalid input: expected number, received {js_string(value)}",
            )
        if not value.is_integer():
            raise PydanticCustomError(
                "invalid_type", "Invalid input: expected int, received number"
            )
    maximum = 2**53 - 1
    if value < -maximum:
        raise PydanticCustomError(
            "too_small", f"Too small: expected int to be >=-{maximum}"
        )
    if value > maximum:
        raise PydanticCustomError("too_big", f"Too big: expected int to be <={maximum}")
    return int(value)


Integer = Annotated[int, BeforeValidator(_number)]
Boolean = Annotated[bool, Field(strict=True)]


class EventTypePatch(BaseModel):
    name: EventName | None = None
    slug: EventSlug | None = None
    description: Annotated[str, StringConstraints(max_length=2000)] | None = None
    duration_minutes: Annotated[Integer, Field(ge=5, le=480)] | None = None
    location_kind: Literal["video", "phone", "in_person", "custom"] | None = None
    location_value: JsonValue = None
    buffer_before_minutes: Annotated[Integer, Field(ge=0, le=240)] | None = None
    buffer_after_minutes: Annotated[Integer, Field(ge=0, le=240)] | None = None
    min_notice_minutes: Annotated[Integer, Field(ge=0, le=10080)] | None = None
    max_per_day: Annotated[Integer, Field(ge=1, le=100)] | None = None
    requires_confirmation: Boolean | None = None
    color: Annotated[str, StringConstraints(max_length=40)] | None = None
    is_active: Boolean | None = None
    position: Integer | None = None

    @field_validator("*", mode="before")
    @classmethod
    def reject_nulls(cls, value: object, info: ValidationInfo) -> object:
        if value is None and info.field_name not in _NULLABLE:
            if info.field_name == "location_kind":
                return cls.validate_location_kind(value)
            expected = (
                "string"
                if info.field_name in ("name", "slug")
                else "boolean"
                if info.field_name in ("is_active", "requires_confirmation")
                else "number"
            )
            raise PydanticCustomError(
                "invalid_type", f"Invalid input: expected {expected}, received null"
            )
        return value

    @field_validator("slug")
    @classmethod
    def validate_slug(cls, value: str | None) -> str | None:
        if value is not None and SLUG_PATTERN.fullmatch(value) is None:
            raise PydanticCustomError(
                "invalid_format", "slug must be lowercase kebab-case"
            )
        return value

    @field_validator("location_kind", mode="before")
    @classmethod
    def validate_location_kind(cls, value: object) -> object:
        if value not in LOCATION_KINDS:
            raise PydanticCustomError(
                "invalid_value",
                'Invalid option: expected one of "video"|"phone"|"in_person"|"custom"',
            )
        return value


class EventTypeCreate(EventTypePatch):
    name: EventName
    slug: EventSlug


class AvailabilityRule(BaseModel):
    day_of_week: Annotated[Integer, Field(ge=0, le=6)]
    start_minute: Annotated[Integer, Field(ge=0, le=1439)]
    end_minute: Annotated[Integer, Field(ge=0, le=1440)]
    timezone: Annotated[str, StringConstraints(min_length=1, max_length=80)]

    @model_validator(mode="after")
    def duration(self) -> Self:
        if self.end_minute <= self.start_minute:
            raise ValueError("Availability must end after it starts")
        return self


class AvailabilityRules(RootModel[list[AvailabilityRule]]):
    pass


_validate_create = validate_body(EventTypeCreate)
_validate_update = validate_body(EventTypePatch)
_validate_rules = validate_body(AvailabilityRules)


class AvailabilitySlot(TypedDict):
    start: str
    end: str
    available: bool


def _is_real_calendar_date(raw: str) -> bool:
    if _CALENDAR_DATE.fullmatch(raw) is None:
        return False
    year, month, day_of_month = map(int, raw.split("-"))
    try:
        date(year, month, day_of_month)
    except ValueError:
        return False
    return True


def _calendar_day(raw: str) -> date | None:
    year, month, day_of_month = map(int, raw.split("-"))
    if not 1 <= day_of_month <= 31:
        return None
    try:
        return date(year, month, 1) + timedelta(days=day_of_month - 1)
    except ValueError:
        return None


def generate_slots(
    day: date,
    duration_minutes: int,
    rules: list[Row],
    *,
    buffer_before_minutes: int = 0,
    buffer_after_minutes: int = 0,
) -> list[AvailabilitySlot]:
    """Return all complete slots in that weekday's configured UTC windows."""
    weekday = (day.weekday() + 1) % 7
    midnight = datetime.combine(day, time.min, tzinfo=UTC)
    step = duration_minutes + buffer_before_minutes + buffer_after_minutes
    if duration_minutes <= 0 or step <= 0:
        raise ValueError("Slot duration must be positive")
    slots = []
    for rule in rules:
        if rule["day_of_week"] != weekday:
            continue
        for offset in range(rule["start_minute"], rule["end_minute"] - step + 1, step):
            start = midnight + timedelta(minutes=offset)
            end = start + timedelta(minutes=duration_minutes)
            slots.append(
                {
                    "start": start.isoformat(timespec="milliseconds").replace(
                        "+00:00", "Z"
                    ),
                    "end": end.isoformat(timespec="milliseconds").replace(
                        "+00:00", "Z"
                    ),
                    "available": True,
                }
            )
    return slots


class EventTypes:
    """Read published event types and write only the authenticated host's data."""

    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _fields(self, body: EventTypePatch) -> Row:
        fields = body.model_dump(exclude_unset=True)
        if self._sqlite and fields.get("location_value") is not None:
            fields["location_value"] = json.dumps(
                fields["location_value"], separators=(",", ":"), ensure_ascii=False
            )
        return fields

    def _event(self, row: Row) -> Row:
        if not self._sqlite:
            return row
        result = {
            **row,
            "is_active": bool(row["is_active"]),
            "requires_confirmation": bool(row["requires_confirmation"]),
        }
        if isinstance(row["location_value"], str):
            try:
                result["location_value"] = json.loads(row["location_value"])
            except ValueError:
                # Older SQLite rows can store this field as an ordinary string.
                return result
        return result

    async def find_active(self, slug: str) -> Row | None:
        row = await self.store.find_one(_EVENTS, slug=slug, is_active=True)
        return self._event(row) if row is not None else None

    async def list_events(
        self, owner: str, *, include_inactive: bool = False
    ) -> list[Row]:
        filters: Row = {"owner_id": owner}
        if not include_inactive:
            filters["is_active"] = True
        rows = await self.store.find_many(
            _EVENTS,
            order_by=("position", "created_at"),
            limit=None,
            **filters,
        )
        return [self._event(row) for row in rows]

    async def create(self, owner: str, body: EventTypeCreate) -> Row:
        return self._event(
            await self.store.create(_EVENTS, {"owner_id": owner, **self._fields(body)})
        )

    async def get(self, owner: str, event_id: str) -> Row | None:
        row = await self.store.find_one(_EVENTS, id=event_id, owner_id=owner)
        return self._event(row) if row is not None else None

    async def update(
        self, owner: str, event_id: str, body: EventTypePatch
    ) -> Row | None:
        patch = self._fields(body)
        row = await self.store.update(_EVENTS, patch, id=event_id, owner_id=owner)
        return self._event(row) if row is not None else None

    async def delete(self, owner: str, event_id: str) -> bool:
        return bool(await self.store.delete(_EVENTS, id=event_id, owner_id=owner))

    async def list_rules(self, owner: str) -> list[Row]:
        return await self.store.find_many(
            _RULES,
            order_by=("day_of_week", "start_minute"),
            limit=None,
            user_id=owner,
        )

    async def replace_rules(
        self, owner: str, rules: list[AvailabilityRule]
    ) -> list[Row]:
        async with self.store.transaction():
            await self.store.lock_key(f"molecule-availability:{owner}")
            await self.store.delete(_RULES, user_id=owner)
            for rule in rules:
                await self.store.create(_RULES, {"user_id": owner, **rule.model_dump()})
            return await self.list_rules(owner)


class EventTypeRoutes:
    """Expose the host catalog and the public slug and slot routes."""

    def __init__(
        self, events: EventTypes, sessions: Sessions, bonds: BondRegistry | None = None
    ) -> None:
        self.events = events
        self.sessions = sessions
        self.locale = I18n(bonds if bonds is not None else BondRegistry())

    def _not_found(self) -> Response:
        return json_response(
            {
                "error": self.locale.translate(
                    "eventType.notFound", default="Event type not found"
                )
            },
            404,
        )

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/event-types")
        router.add_api_route("/by-slug/{slug}", self.published, methods=["GET"])
        router.add_api_route(
            "/by-slug/{slug}/availability", self.availability, methods=["GET"]
        )
        router.add_api_route("/availability/rules", self.rules, methods=["GET"])
        router.add_api_route("/availability/rules", self.replace_rules, methods=["PUT"])
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/{event_id}", self.read, methods=["GET"])
        router.add_api_route("/{event_id}", self.update, methods=["PUT"])
        router.add_api_route(
            "/{event_id}", self.delete, methods=["DELETE"], status_code=204
        )
        return router

    async def _owner(self, request: Request) -> str:
        return (await self.sessions.authenticate(request)).user_id

    async def list(self, request: Request) -> Response:
        return json_response(
            await self.events.list_events(
                await self._owner(request), include_inactive=True
            )
        )

    async def create(self, request: Request) -> Response:
        body = cast(EventTypeCreate, (await _validate_create(request)).body)
        owner = await self._owner(request)
        return json_response(await self.events.create(owner, body), 201)

    async def read(self, request: Request, event_id: str) -> Response:
        owner = await self._owner(request)
        normalized = resource_id(event_id)
        event = (
            await self.events.get(owner, normalized) if normalized is not None else None
        )
        return json_response(event) if event is not None else self._not_found()

    async def update(self, request: Request, event_id: str) -> Response:
        body = cast(EventTypePatch, (await _validate_update(request)).body)
        owner = await self._owner(request)
        normalized = resource_id(event_id)
        if normalized is None:
            return self._not_found()
        event = await self.events.update(owner, normalized, body)
        return json_response(event) if event is not None else self._not_found()

    async def delete(self, request: Request, event_id: str) -> Response:
        owner = await self._owner(request)
        normalized = resource_id(event_id)
        removed = normalized is not None and await self.events.delete(owner, normalized)
        return Response(status_code=204) if removed else self._not_found()

    async def published(self, slug: str) -> Response:
        event = await self.events.find_active(slug)
        return (
            json_response({"eventType": event})
            if event is not None
            else self._not_found()
        )

    async def availability(self, request: Request, slug: str) -> Response:
        dates = request.query_params.getlist("date")
        if len(dates) != 1:
            raise RequestValidationError(
                [
                    {
                        "field": "date",
                        "message": "Invalid input: expected string, received "
                        + ("array" if dates else "undefined"),
                        "code": "invalid_type",
                    }
                ],
                ValidateOptions(),
                self.locale.translate("validation.failed", default="Validation failed"),
            )
        raw_date = dates[0]
        errors = []
        if _CALENDAR_DATE.fullmatch(raw_date) is None:
            errors.append(
                {
                    "field": "date",
                    "message": "date must be YYYY-MM-DD",
                    "code": "invalid_format",
                }
            )
        if not _is_real_calendar_date(raw_date):
            errors.append(
                {
                    "field": "date",
                    "message": "date must be a valid calendar date",
                    "code": "custom",
                }
            )
        if errors:
            raise RequestValidationError(
                errors,
                ValidateOptions(),
                self.locale.translate("validation.failed", default="Validation failed"),
            )
        event = await self.events.find_active(slug)
        if event is None:
            return self._not_found()
        rules = await self.events.list_rules(event["owner_id"])
        day = _calendar_day(raw_date)
        slots = (
            generate_slots(
                day,
                event["duration_minutes"],
                rules,
                buffer_before_minutes=event["buffer_before_minutes"],
                buffer_after_minutes=event["buffer_after_minutes"],
            )
            if day is not None
            else []
        )
        return json_response(
            {"slots": slots, "duration_minutes": event["duration_minutes"]}
        )

    async def rules(self, request: Request) -> Response:
        return json_response(await self.events.list_rules(await self._owner(request)))

    async def replace_rules(self, request: Request) -> Response:
        body = cast(AvailabilityRules, (await _validate_rules(request)).body)
        owner = await self._owner(request)
        return json_response(await self.events.replace_rules(owner, body.root))
