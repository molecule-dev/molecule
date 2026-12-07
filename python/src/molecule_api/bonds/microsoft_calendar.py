"""Microsoft Graph calendar operations and free-window normalization."""

import re
from collections.abc import Mapping, Sequence
from typing import cast

from molecule_api.bonds.calendar_http import (
    CalendarHttp,
    object_fields,
    object_list,
    operation_result,
    path_segment,
    text_field,
)
from molecule_api.bonds.microsoft_oauth import MicrosoftOAuth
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

_OFFSET = re.compile(r"(?:Z|[+-]\d{2}:?\d{2})$")


def _graph_time(value: object, *, all_day: bool = False) -> str:
    raw = object_fields(value)
    date_time = text_field(raw.get("dateTime"))
    if all_day:
        return date_time[:10]
    if date_time and raw.get("timeZone") == "UTC" and not _OFFSET.search(date_time):
        return date_time + "Z"
    return date_time


def _attendee(raw: Mapping[str, object]) -> EventAttendee | None:
    address = object_fields(raw.get("emailAddress"))
    email = text_field(address.get("address"))
    if not email:
        return None
    result: EventAttendee = {"email": email}
    if raw.get("type") == "optional":
        result["optional"] = True
    if isinstance(display_name := address.get("name"), str):
        result["displayName"] = display_name
    if isinstance(status := object_fields(raw.get("status")).get("response"), str):
        result["responseStatus"] = status
    return result


class MicrosoftCalendar(CalendarHttp):
    vendor = "Microsoft"
    prefix = "MICROSOFT"
    calendar_path = "me/calendars"
    default_api_url = "https://graph.microsoft.com/v1.0"
    default_token_url = "https://login.microsoftonline.com/common/oauth2/v2.0/token"
    default_scope: str = "https://graph.microsoft.com/.default offline_access"
    secret_definitions = MicrosoftOAuth.secret_definitions

    def _event_result(self, data: Mapping[str, object]) -> CalendarEvent:
        all_day = bool(data.get("isAllDay"))
        start, end = object_fields(data.get("start")), object_fields(data.get("end"))
        event: dict[str, object] = {
            "summary": text_field(data.get("subject")),
            "allDay": all_day,
            "start": _graph_time(start, all_day=all_day),
            "end": _graph_time(end, all_day=all_day),
            "metadata": dict(data),
        }
        extras = {
            "id": data.get("id"),
            "description": object_fields(data.get("body")).get(
                "content", data.get("bodyPreview")
            ),
            "location": object_fields(data.get("location")).get("displayName"),
            "timeZone": start.get("timeZone", end.get("timeZone")),
            "hangoutLink": object_fields(data.get("onlineMeeting")).get(
                "joinUrl", data.get("onlineMeetingUrl")
            ),
        }
        event.update(
            {key: value for key, value in extras.items() if isinstance(value, str)}
        )
        show_as = data.get("showAs")
        if show_as in ("free", "workingElsewhere", "tentative"):
            event["status"] = "tentative"
        elif show_as in ("busy", "oof"):
            event["status"] = "confirmed"
        attendees = [
            person
            for raw in object_list(data.get("attendees"))
            if (person := _attendee(raw)) is not None
        ]
        if attendees:
            event["attendees"] = attendees
        return cast(CalendarEvent, event)

    def _event_payload(
        self, event: CalendarEvent | EventUpdates
    ) -> Mapping[str, object]:
        fields: Mapping[str, object] = event
        payload: dict[str, object] = {}
        if "summary" in event:
            payload["subject"] = event["summary"]
        if "description" in event:
            payload["body"] = {"contentType": "text", "content": event["description"]}
        if "location" in event:
            payload["location"] = {"displayName": event["location"]}
        time_zone = "UTC" if event.get("allDay") else event.get("timeZone", "UTC")
        for field in ("start", "end"):
            if field in fields:
                payload[field] = {"dateTime": fields[field], "timeZone": time_zone}
        if "allDay" in event:
            payload["isAllDay"] = event["allDay"]
        if "attendees" in event:
            payload["attendees"] = [
                {
                    "type": "optional" if person.get("optional") else "required",
                    "emailAddress": {
                        "address": person["email"],
                        **(
                            {"name": person["displayName"]}
                            if person.get("displayName")
                            else {}
                        ),
                    },
                }
                for person in event["attendees"]
            ]
        return payload

    async def list_calendars(
        self, credentials: CalendarUserCredentials
    ) -> CalendarOperationResult[list[CalendarSummary]]:
        out, refreshed = await self._call(
            "GET", self.calendar_path, credentials, "list calendars"
        )
        calendars = []
        for item in object_list(out.get("value")):
            result: CalendarSummary = {
                "id": text_field(item.get("id")),
                "summary": text_field(item.get("name")),
                "accessRole": "writer" if item.get("canEdit") else "reader",
            }
            if isinstance(description := item.get("description"), str):
                result["description"] = description
            if isinstance(primary := item.get("isDefaultCalendar"), bool):
                result["primary"] = primary
            calendars.append(result)
        return operation_result(calendars, refreshed)

    async def list_events(
        self,
        credentials: CalendarUserCredentials,
        calendar_id: str,
        options: ListEventsOptions,
    ) -> CalendarOperationResult[list[CalendarEvent]]:
        query: dict[str, str | int] = {
            "startDateTime": options["timeMin"],
            "endDateTime": options["timeMax"],
            "$orderby": "lastModifiedDateTime"
            if options.get("orderBy") == "updated"
            else "start/dateTime",
        }
        if "maxResults" in options:
            query["$top"] = options["maxResults"]
        path = f"{self.calendar_path}/{path_segment(calendar_id)}/calendarView"
        out, refreshed = await self._call(
            "GET", path, credentials, "list events", query=query
        )
        return operation_result(
            [self._event_result(item) for item in object_list(out.get("value"))],
            refreshed,
        )

    async def find_free_slots(
        self,
        credentials: CalendarUserCredentials,
        calendar_ids: Sequence[str],
        options: FindFreeSlotsOptions,
    ) -> CalendarOperationResult[FreeBusyResult]:
        zone = options.get("timeZone", "UTC")
        payload = {
            "schedules": list(calendar_ids),
            "availabilityViewInterval": 30,
            "startTime": {"dateTime": options["timeMin"], "timeZone": zone},
            "endTime": {"dateTime": options["timeMax"], "timeZone": zone},
        }
        out, refreshed = await self._call(
            "POST",
            "me/calendar/getSchedule",
            credentials,
            "find free slots",
            payload=payload,
        )
        entries = object_list(out.get("value"))
        schedules = {text_field(entry.get("scheduleId")): entry for entry in entries}
        busy: list[BusyBlock] = []
        for index, calendar_id in enumerate(calendar_ids):
            entry = schedules.get(calendar_id) or (
                entries[index] if index < len(entries) else {}
            )
            for item in object_list(entry.get("scheduleItems")):
                if item.get("status") == "free":
                    continue
                start, end = (
                    _graph_time(item.get("start")),
                    _graph_time(item.get("end")),
                )
                if start and end:
                    busy.append({"start": start, "end": end, "calendarId": calendar_id})
        result: FreeBusyResult = {
            "busy": busy,
            "freeSlots": compute_free_slots(
                busy, options["timeMin"], options["timeMax"], options["durationMinutes"]
            ),
        }
        return operation_result(result, refreshed)
