"""Google Calendar v3 operations with normalized events and free windows."""

from collections.abc import Mapping, Sequence
from typing import cast

from molecule_api.bonds.calendar_http import (
    CalendarHttp,
    object_fields,
    object_list,
    operation_result,
    text_field,
)
from molecule_api.bonds.google_oauth import GoogleOAuth
from molecule_api.calendar import (
    BusyBlock,
    CalendarEvent,
    CalendarOperationResult,
    CalendarSummary,
    CalendarUserCredentials,
    EventAttendee,
    EventUpdates,
    FindFreeSlotsOptions,
    FreeBusyResult,
    ListEventsOptions,
    compute_free_slots,
)


def _attendees(items: object) -> list[EventAttendee]:
    return [
        cast(
            EventAttendee,
            {
                key: person[key]
                for key in ("email", "displayName", "optional", "responseStatus")
                if key in person
            },
        )
        for person in object_list(items)
        if isinstance(person.get("email"), str) and person["email"]
    ]


class GoogleCalendar(CalendarHttp):
    vendor = "Google"
    prefix = "GOOGLE"
    calendar_path = "calendars"
    default_api_url = "https://www.googleapis.com/calendar/v3"
    default_token_url = "https://oauth2.googleapis.com/token"
    secret_definitions = GoogleOAuth.secret_definitions

    def _event_result(self, data: Mapping[str, object]) -> CalendarEvent:
        start, end = (object_fields(data.get(field)) for field in ("start", "end"))
        event: dict[str, object] = {
            "summary": text_field(data.get("summary")),
            "start": text_field(start.get("dateTime"), text_field(start.get("date"))),
            "end": text_field(end.get("dateTime"), text_field(end.get("date"))),
            "allDay": bool(start.get("date") and not start.get("dateTime")),
            "metadata": dict(data),
        }
        for key in ("id", "description", "location", "status", "hangoutLink"):
            if isinstance(data.get(key), str):
                event[key] = data[key]
        time_zone = start.get("timeZone") or end.get("timeZone")
        if isinstance(time_zone, str):
            event["timeZone"] = time_zone
        if isinstance(data.get("attendees"), list):
            event["attendees"] = _attendees(data["attendees"])
        return cast(CalendarEvent, event)

    def _event_payload(
        self, event: CalendarEvent | EventUpdates
    ) -> Mapping[str, object]:
        payload: dict[str, object] = {
            key: event[key]
            for key in ("summary", "description", "location", "status")
            if key in event
        }
        for field in ("start", "end"):
            if field not in event:
                continue
            if event.get("allDay", False):
                payload[field] = {"date": event[field]}
            else:
                boundary = {"dateTime": event[field]}
                if event.get("timeZone"):
                    boundary["timeZone"] = event["timeZone"]
                payload[field] = boundary
        if "attendees" in event:
            payload["attendees"] = [dict(attendee) for attendee in event["attendees"]]
        return payload

    async def list_calendars(
        self, credentials: CalendarUserCredentials
    ) -> CalendarOperationResult[list[CalendarSummary]]:
        out, refreshed = await self._call(
            "GET", "users/me/calendarList", credentials, "list calendars"
        )
        result = [
            cast(
                CalendarSummary,
                {
                    key: item[key]
                    for key in (
                        "id",
                        "summary",
                        "description",
                        "timeZone",
                        "primary",
                        "accessRole",
                    )
                    if key in item
                },
            )
            for item in object_list(out.get("items"))
        ]
        return operation_result(result, refreshed)

    async def list_events(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        options: ListEventsOptions,
    ) -> CalendarOperationResult[list[CalendarEvent]]:
        query: dict[str, str | int] = {
            "timeMin": options["timeMin"],
            "timeMax": options["timeMax"],
            "singleEvents": "true" if options.get("singleEvents", True) else "false",
            "orderBy": options.get("orderBy", "startTime"),
        }
        if "maxResults" in options:
            query["maxResults"] = options["maxResults"]
        out, refreshed = await self._call(
            "GET", self._events(calendar_id), credentials, "list events", query=query
        )
        return operation_result(
            [self._event_result(item) for item in object_list(out.get("items"))],
            refreshed,
        )

    async def find_free_slots(
        self,
        credentials: CalendarUserCredentials,
        calendar_ids: Sequence[str],
        options: FindFreeSlotsOptions,
    ) -> CalendarOperationResult[FreeBusyResult]:
        payload: dict[str, object] = {
            "timeMin": options["timeMin"],
            "timeMax": options["timeMax"],
            "items": [{"id": calendar_id} for calendar_id in calendar_ids],
        }
        if options.get("timeZone"):
            payload["timeZone"] = options["timeZone"]
        out, refreshed = await self._call(
            "POST", "freeBusy", credentials, "find free slots", payload=payload
        )
        calendars = object_fields(out.get("calendars"))
        busy: list[BusyBlock] = []
        for calendar_id in calendar_ids:
            for entry in object_list(
                object_fields(calendars.get(calendar_id)).get("busy")
            ):
                busy.append(
                    {
                        "start": text_field(entry.get("start")),
                        "end": text_field(entry.get("end")),
                        "calendarId": calendar_id,
                    }
                )
        result: FreeBusyResult = {
            "busy": busy,
            "freeSlots": compute_free_slots(
                busy, options["timeMin"], options["timeMax"], options["durationMinutes"]
            ),
        }
        return operation_result(result, refreshed)
