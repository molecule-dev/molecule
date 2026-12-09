"""App-scoped user calendar operations and availability contracts."""

from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from math import isfinite
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "calendar"


class CalendarSummary(TypedDict):
    id: str
    summary: str
    description: NotRequired[str]
    timeZone: NotRequired[str]
    primary: NotRequired[bool]
    accessRole: NotRequired[str]


class EventAttendee(TypedDict):
    email: str
    displayName: NotRequired[str]
    optional: NotRequired[bool]
    responseStatus: NotRequired[str]


class EventUpdates(TypedDict, total=False):
    summary: str
    description: str
    location: str
    start: str
    end: str
    timeZone: str
    allDay: bool
    attendees: Sequence[EventAttendee]
    status: str
    hangoutLink: str
    metadata: dict[str, object]


class CalendarEvent(TypedDict):
    summary: str
    start: str
    end: str
    id: NotRequired[str]
    description: NotRequired[str]
    location: NotRequired[str]
    timeZone: NotRequired[str]
    allDay: NotRequired[bool]
    attendees: NotRequired[Sequence[EventAttendee]]
    status: NotRequired[str]
    hangoutLink: NotRequired[str]
    metadata: NotRequired[dict[str, object]]


class ListEventsOptions(TypedDict):
    timeMin: str
    timeMax: str
    maxResults: NotRequired[int]
    singleEvents: NotRequired[bool]
    orderBy: NotRequired[Literal["startTime", "updated"]]


class FindFreeSlotsOptions(TypedDict):
    timeMin: str
    timeMax: str
    durationMinutes: float
    timeZone: NotRequired[str]


class FreeSlot(TypedDict):
    start: str
    end: str


class BusyBlock(FreeSlot):
    calendarId: str


class FreeBusyResult(TypedDict):
    busy: list[BusyBlock]
    freeSlots: list[FreeSlot]


class CalendarUserCredentials(TypedDict):
    accessToken: str
    refreshToken: str
    expiresAt: NotRequired[float]


class CalendarOperationResult[T](TypedDict):
    data: T
    credentials: NotRequired[CalendarUserCredentials]


def _parse_time(value: str) -> datetime | None:
    try:
        moment = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return moment if moment.tzinfo is not None else moment.replace(tzinfo=UTC)


def _isoformat(value: datetime) -> str:
    return (
        value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    )


def compute_free_slots(
    busy: Sequence[FreeSlot],
    window_start: str,
    window_end: str,
    duration_minutes: float,
) -> list[FreeSlot]:
    start, end = _parse_time(window_start), _parse_time(window_end)
    if (
        start is None
        or end is None
        or end <= start
        or not isfinite(duration_minutes)
        or duration_minutes <= 0
    ):
        return []
    if duration_minutes > (end - start).total_seconds() / 60:
        return []
    duration = timedelta(minutes=duration_minutes)
    limits: list[tuple[datetime, datetime]] = []
    for block in busy:
        lower, upper = _parse_time(block["start"]), _parse_time(block["end"])
        if lower is None or upper is None:
            continue
        lower, upper = max(start, lower), min(end, upper)
        if lower < upper:
            limits.append((lower, upper))
    cursor = start
    free: list[FreeSlot] = []
    for lower, upper in sorted(limits):
        if lower > cursor and lower - cursor >= duration:
            free.append({"start": _isoformat(cursor), "end": _isoformat(lower)})
        cursor = max(upper, cursor)
    if end > cursor and end - cursor >= duration:
        free.append({"start": _isoformat(cursor), "end": _isoformat(end)})
    return free


@runtime_checkable
class CalendarProvider(Protocol):
    async def list_calendars(
        self, credentials: CalendarUserCredentials
    ) -> CalendarOperationResult[list[CalendarSummary]]: ...
    async def list_events(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        options: ListEventsOptions,
    ) -> CalendarOperationResult[list[CalendarEvent]]: ...
    async def create_event(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        event: CalendarEvent,
    ) -> CalendarOperationResult[CalendarEvent]: ...
    async def update_event(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        event_id: str,
        updates: EventUpdates,
    ) -> CalendarOperationResult[CalendarEvent]: ...
    async def delete_event(
        self, credentials: CalendarUserCredentials, calendar_id: str, event_id: str
    ) -> CalendarOperationResult[None]: ...
    async def find_free_slots(
        self,
        credentials: CalendarUserCredentials,
        calendar_ids: Sequence[str],
        options: FindFreeSlotsOptions,
    ) -> CalendarOperationResult[FreeBusyResult]: ...


class Calendar:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: CalendarProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> CalendarProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, CalendarProvider):
            raise TypeError("The calendar bond must implement CalendarProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_optional_provider(self) -> CalendarProvider | None:
        return self.get_provider() if self.has_provider() else None

    async def list_calendars(
        self, credentials: CalendarUserCredentials
    ) -> CalendarOperationResult[list[CalendarSummary]]:
        return await self.get_provider().list_calendars(credentials)

    async def list_events(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        options: ListEventsOptions,
    ) -> CalendarOperationResult[list[CalendarEvent]]:
        return await self.get_provider().list_events(credentials, calendar_id, options)

    async def create_event(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        event: CalendarEvent,
    ) -> CalendarOperationResult[CalendarEvent]:
        return await self.get_provider().create_event(credentials, calendar_id, event)

    async def update_event(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        event_id: str,
        updates: EventUpdates,
    ) -> CalendarOperationResult[CalendarEvent]:
        return await self.get_provider().update_event(
            credentials, calendar_id, event_id, updates
        )

    async def delete_event(
        self, credentials: CalendarUserCredentials, calendar_id: str, event_id: str
    ) -> CalendarOperationResult[None]:
        return await self.get_provider().delete_event(
            credentials, calendar_id, event_id
        )

    async def find_free_slots(
        self,
        credentials: CalendarUserCredentials,
        calendar_ids: Sequence[str],
        options: FindFreeSlotsOptions,
    ) -> CalendarOperationResult[FreeBusyResult]:
        return await self.get_provider().find_free_slots(
            credentials, calendar_ids, options
        )
