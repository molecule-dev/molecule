"""Exercise Google and Microsoft calendar requests, refresh, and availability."""

import asyncio
import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.calendar_http import CalendarRequestError
from molecule_api.bonds.google_calendar import GoogleCalendar
from molecule_api.bonds.microsoft_calendar import MicrosoftCalendar
from molecule_api.calendar import Calendar, compute_free_slots

START, END = "2026-08-01T08:00:00Z", "2026-08-01T12:00:00Z"
BUSY_START, BUSY_END = "2026-08-01T09:00:00Z", "2026-08-01T10:00:00Z"
CALENDAR = "owner@example.test/team"
EVENT = "fixture/a"


def test_calendar_free_slot_contract_matches_typescript():
    node = shutil.which("node")
    upstream = Path(__file__).resolve().parents[2] / "packages/api/bonds/calendar"
    if node is None or not upstream.is_dir():
        pytest.skip("Node and the TypeScript calendar providers are required")
    examples = [
        (
            [
                {"start": BUSY_START, "end": BUSY_END},
                {"start": "2026-08-01T09:45:00Z", "end": "2026-08-01T10:30:00Z"},
                {"start": "2026-08-01T07:30:00Z", "end": "2026-08-01T08:15:00Z"},
                {"start": "bad", "end": END},
            ],
            START,
            END,
            30,
        ),
        ([], START, END, 0),
        ([], START, END, 300),
        ([], "bad", END, 30),
        ([], END, START, 30),
        ([], START, END, 240),
        ([{"start": START, "end": END}], START, END, 30),
    ]
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            r"""
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
const examples = JSON.parse(readFileSync(0, 'utf8'));
const results = [];
for (const vendor of ['google', 'microsoft']) {
  const code = readFileSync(`${process.argv[1]}/${vendor}/src/provider.ts`, 'utf8');
  const body = code.slice(code.indexOf('export const computeFreeSlots =')).split('\n/**')[0];
  const source = Buffer.from(stripTypeScriptTypes(body)).toString('base64');
  const { computeFreeSlots } = await import(`data:text/javascript;base64,${source}`);
  results.push(examples.map(args => computeFreeSlots(...args)));
}
console.log(JSON.stringify(results));
""",
            str(upstream),
        ],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
        input=json.dumps(examples),
    )
    expected = [compute_free_slots(*case) for case in examples]
    assert json.loads(result.stdout) == [expected, expected]


@pytest.fixture(params=[GoogleCalendar, MicrosoftCalendar])
def calendar_receiver(request):
    provider_type = request.param
    microsoft = provider_type is MicrosoftCalendar
    client_id, secret, original, access, refresh, rotated = (
        uuid4().hex for _ in range(6)
    )
    calls = []
    event = (
        {
            "id": EVENT,
            "subject": "Fixture",
            "body": {"content": "Notes"},
            "location": {"displayName": "Library"},
            "start": {"dateTime": "2026-08-01T00:00:00", "timeZone": "UTC"},
            "end": {"dateTime": "2026-08-02T00:00:00", "timeZone": "UTC"},
            "isAllDay": True,
            "showAs": "busy",
            "onlineMeeting": {"joinUrl": "https://example.test/meeting"},
            "attendees": [
                {
                    "type": "optional",
                    "emailAddress": {"address": "guest@example.test", "name": "Guest"},
                    "status": {"response": "accepted"},
                }
            ],
        }
        if microsoft
        else {
            "id": EVENT,
            "summary": "Fixture",
            "description": "Notes",
            "location": "Library",
            "start": {"date": "2026-08-01"},
            "end": {"date": "2026-08-02"},
            "status": "confirmed",
            "hangoutLink": "https://example.test/meeting",
            "attendees": [
                {
                    "email": "guest@example.test",
                    "displayName": "Guest",
                    "optional": True,
                    "responseStatus": "accepted",
                }
            ],
        }
    )

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            if status != 204:
                self.wfile.write(json.dumps(body).encode())

        def handle_request(self):
            path = urlsplit(self.path)
            raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            if path.path == "/token":
                wire_format = "json" if raw.startswith(b"{") else "form"
                payload = (
                    json.loads(raw)
                    if wire_format == "json"
                    else {
                        key: values[0] for key, values in parse_qs(raw.decode()).items()
                    }
                )
                ok = all(
                    payload.get(field) == value
                    for field, value in {
                        "client_id": client_id,
                        "client_secret": secret,
                        "refresh_token": refresh,
                        "grant_type": "refresh_token",
                    }.items()
                )
                calls.append(("token", ok, "scope" in payload, wire_format))
                data = {"access_token": access, "expires_in": 600}
                if microsoft:
                    data["refresh_token"] = rotated
                self.reply(200 if ok else 400, data)
                return
            body = json.loads(raw) if raw else None
            authenticated = self.headers.get("Authorization") == f"Bearer {access}"
            calls.append(
                (self.command, path.path, parse_qs(path.query), body, authenticated)
            )
            if not authenticated:
                self.reply(401, {"error": f"Private vendor detail {secret}"})
            elif self.command == "GET" and path.path.endswith(
                ("/calendarList", "/calendars")
            ):
                self.reply(
                    200,
                    {
                        "value": [
                            {
                                "id": CALENDAR,
                                "name": "Shared",
                                "isDefaultCalendar": True,
                                "canEdit": True,
                            }
                        ]
                    }
                    if microsoft
                    else {
                        "items": [
                            {
                                "id": CALENDAR,
                                "summary": "Shared",
                                "primary": True,
                                "accessRole": "writer",
                            }
                        ]
                    },
                )
            elif self.command == "GET":
                self.reply(200, {"value" if microsoft else "items": [event]})
            elif self.command == "DELETE":
                self.reply(204, {})
            elif path.path.endswith("/freeBusy"):
                self.reply(
                    200,
                    {
                        "calendars": {
                            CALENDAR: {"busy": [{"start": BUSY_START, "end": BUSY_END}]}
                        }
                    },
                )
            elif path.path.endswith("/getSchedule"):
                self.reply(
                    200,
                    {
                        "value": [
                            {
                                "scheduleId": CALENDAR,
                                "scheduleItems": [
                                    {
                                        "status": "free",
                                        "start": {"dateTime": START},
                                        "end": {"dateTime": END},
                                    },
                                    {
                                        "status": "busy",
                                        "start": {
                                            "dateTime": BUSY_START[:-1],
                                            "timeZone": "UTC",
                                        },
                                        "end": {
                                            "dateTime": BUSY_END[:-1],
                                            "timeZone": "UTC",
                                        },
                                    },
                                ],
                            }
                        ]
                    },
                )
            elif self.command == "PATCH":
                self.reply(
                    200,
                    event
                    | (
                        {"subject": body["subject"]}
                        if microsoft
                        else {"summary": body["summary"]}
                    ),
                )
            else:
                self.reply(201, event)

        do_GET = do_POST = do_PATCH = do_DELETE = handle_request

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            base = f"http://127.0.0.1:{server.server_port}"
            provider = provider_type(
                api_base_url=base + "/v1",
                token_url=base + "/token",
                client_id=client_id,
                client_secret=secret,
            )
            yield (
                provider,
                microsoft,
                {"accessToken": original, "refreshToken": refresh},
                access,
                rotated,
                calls,
                base,
                client_id,
                secret,
            )
        finally:
            server.shutdown()
            worker.join(timeout=1)


async def test_calendar_matches_published_provider_over_http(calendar_receiver):
    node, oracle = shutil.which("node"), os.getenv("MOLECULE_TEST_CALENDAR_JS_DIR")
    if node is None or not oracle:
        pytest.skip("The pinned calendar adapters are unavailable")
    (
        provider,
        microsoft,
        credentials,
        access,
        rotated,
        calls,
        base,
        client_id,
        secret,
    ) = calendar_receiver
    vendor = "microsoft" if microsoft else "google"
    package = Path(oracle) / f"node_modules/@molecule/api-calendar-{vendor}"
    event = {
        "summary": "Fixture",
        "start": "2026-08-01",
        "end": "2026-08-02",
        "allDay": True,
        "description": "Notes",
        "location": "Library",
        "attendees": [
            {"email": "guest@example.test", "displayName": "Guest", "optional": True}
        ],
    }
    window = {"timeMin": START, "timeMax": END}
    list_options = {
        **window,
        "singleEvents": False,
        "orderBy": "updated",
        "maxResults": 12,
    }
    free_options = {**window, "durationMinutes": 30, "timeZone": "UTC"}
    result = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
import { readFileSync } from 'node:fs';
const { settings, credentials, calendar, eventId, event, listOptions, freeOptions } = JSON.parse(readFileSync(0, 'utf8'));
const { createProvider } = await import(`${process.argv[1]}/dist/index.js`);
const provider = createProvider(settings);
const initial = await provider.listCalendars(credentials);
const proactive = await provider.listCalendars({ ...credentials, expiresAt: 0 });
const active = initial.credentials;
const result = [initial, proactive];
result.push(await provider.listEvents(active, calendar, listOptions));
result.push(await provider.createEvent(active, calendar, event));
result.push(await provider.updateEvent(active, calendar, eventId, { summary: 'Changed' }));
result.push(await provider.findFreeSlots(active, [calendar], freeOptions));
result.push({ data: null, ...await provider.deleteEvent(active, calendar, eventId) });
result.at(-1).data ??= null;
console.log(JSON.stringify(result));
""",
            package.as_uri(),
        ],
        input=json.dumps(
            {
                "settings": {
                    "clientId": client_id,
                    "clientSecret": secret,
                    "apiBaseUrl": base + "/v1",
                    "tokenUrl": base + "/token",
                },
                "credentials": credentials,
                "calendar": CALENDAR,
                "eventId": EVENT,
                "event": event,
                "listOptions": list_options,
                "freeOptions": free_options,
            }
        ),
        capture_output=True,
        text=True,
        check=False,
        timeout=15,
    )
    if result.returncode:
        requests = [call[:2] if call[0] != "token" else ("token",) for call in calls]
        pytest.fail(
            f"The published {vendor} adapter exited after {requests}", pytrace=False
        )
    expected = json.loads(result.stdout)
    expected_calls = calls.copy()
    calls.clear()
    try:
        initial = await provider.list_calendars(credentials)
        proactive = await provider.list_calendars({**credentials, "expiresAt": 0})
        active = initial["credentials"]
        actual = [
            initial,
            proactive,
            await provider.list_events(active, CALENDAR, list_options),
            await provider.create_event(active, CALENDAR, event),
            await provider.update_event(
                active, CALENDAR, EVENT, {"summary": "Changed"}
            ),
            await provider.find_free_slots(active, [CALENDAR], free_options),
            await provider.delete_event(active, CALENDAR, EVENT),
        ]
        for python, typescript in zip(actual, expected, strict=True):
            assert python["data"] == typescript["data"]
            observed, reference = (
                python.get("credentials"),
                typescript.get("credentials"),
            )
            if reference is None:
                assert observed is None
                continue
            if (
                observed is None
                or observed["accessToken"] != access
                or observed["accessToken"] != reference["accessToken"]
            ):
                pytest.fail(
                    "Access credential propagation differs from the original provider",
                    pytrace=False,
                )
            if (
                observed["refreshToken"]
                != (rotated if microsoft else credentials["refreshToken"])
                or observed["refreshToken"] != reference["refreshToken"]
            ):
                pytest.fail(
                    "Refresh credential propagation differs from the original provider",
                    pytrace=False,
                )
            assert abs(observed["expiresAt"] - reference["expiresAt"]) < 5000
        assert [call[-1] for call in calls if call[0] == "token"] == ["form", "form"]
        assert [call[-1] for call in expected_calls if call[0] == "token"] == [
            "json",
            "json",
        ]

        def logical_requests(requests):
            return [call[:-1] if call[0] == "token" else call for call in requests]

        assert logical_requests(calls) == logical_requests(expected_calls)
    finally:
        await provider.close()


async def test_calendar_provider_wire_refresh_and_operations(calendar_receiver):
    provider, microsoft, credentials, access, rotated, calls, base, _, secret = (
        calendar_receiver
    )
    calendar = Calendar(BondRegistry())
    local = type(provider)(
        api_base_url=base + "/v1", token_url=base + "/token", client_id=""
    )
    try:
        assert calendar.get_optional_provider() is None
        calendar.set_provider(provider)
        assert calendar.get_optional_provider() is provider
        first = await calendar.list_calendars(credentials)
        assert [call[0] for call in calls] == ["GET", "token", "GET"]
        assert (
            calls[0][-1] is False
            and calls[1] == ("token", True, microsoft, "form")
            and calls[2][-1] is True
        )
        assert first["data"] == [
            {
                "id": CALENDAR,
                "summary": "Shared",
                "primary": True,
                "accessRole": "writer",
            }
        ]
        active = first["credentials"]
        assert active["accessToken"] == access and active["expiresAt"] > 0
        assert active["refreshToken"] == (
            rotated if microsoft else credentials["refreshToken"]
        )

        expired = credentials | {"expiresAt": 0}
        second = await calendar.list_calendars(expired)
        assert [call[0] for call in calls[3:]] == ["token", "GET"]
        assert "credentials" in second
        with pytest.raises(CalendarRequestError, match="CLIENT_ID") as missing:
            await local.list_calendars(expired)
        assert secret not in str(missing.value)
        assert len(calls) == 5

        result = await calendar.list_events(
            active,
            CALENDAR,
            {
                "timeMin": START,
                "timeMax": END,
                "maxResults": 20,
                "orderBy": "updated",
                "singleEvents": False,
            },
        )
        assert "credentials" not in result
        event = result["data"][0]
        assert event["id"] == EVENT and event["allDay"]
        assert (event["start"], event["end"], event["status"]) == (
            "2026-08-01",
            "2026-08-02",
            "confirmed",
        )
        assert event["description"] == "Notes" and event["location"] == "Library"
        assert event["hangoutLink"] == "https://example.test/meeting"
        assert event["attendees"] == [
            {
                "email": "guest@example.test",
                "optional": True,
                "displayName": "Guest",
                "responseStatus": "accepted",
            }
        ]
        assert calls[-1][1].endswith(
            "owner%40example.test%2Fteam/" + ("calendarView" if microsoft else "events")
        )
        assert calls[-1][2] == (
            {
                "startDateTime": [START],
                "endDateTime": [END],
                "$top": ["20"],
                "$orderby": ["lastModifiedDateTime"],
            }
            if microsoft
            else {
                "timeMin": [START],
                "timeMax": [END],
                "maxResults": ["20"],
                "orderBy": ["updated"],
                "singleEvents": ["false"],
            }
        )
        await calendar.create_event(active, CALENDAR, event)
        payload = calls[-1][3]
        assert "id" not in payload and "metadata" not in payload
        assert payload["start"] == (
            {"dateTime": "2026-08-01", "timeZone": "UTC"}
            if microsoft
            else {"date": "2026-08-01"}
        )
        assert (
            await calendar.update_event(active, CALENDAR, EVENT, {"summary": "Updated"})
        )["data"]["summary"] == "Updated"
        assert calls[-1][1].endswith("events/fixture%2Fa") and calls[-1][3] == (
            {"subject": "Updated"} if microsoft else {"summary": "Updated"}
        )
        assert await calendar.delete_event(active, CALENDAR, EVENT) == {"data": None}
        assert calls[-1][0] == "DELETE"

        available = (
            await calendar.find_free_slots(
                active,
                [CALENDAR],
                {
                    "timeMin": START,
                    "timeMax": END,
                    "durationMinutes": 30,
                    "timeZone": "UTC",
                },
            )
        )["data"]
        assert available["busy"] == [
            {"start": BUSY_START, "end": BUSY_END, "calendarId": CALENDAR}
        ]
        assert len(available["freeSlots"]) == 2
        assert available["freeSlots"][0]["end"] == "2026-08-01T09:00:00.000Z"
        assert calls[-1][3] == (
            {
                "schedules": [CALENDAR],
                "availabilityViewInterval": 30,
                "startTime": {"dateTime": START, "timeZone": "UTC"},
                "endTime": {"dateTime": END, "timeZone": "UTC"},
            }
            if microsoft
            else {
                "timeMin": START,
                "timeMax": END,
                "items": [{"id": CALENDAR}],
                "timeZone": "UTC",
            }
        )
    finally:
        await provider.close()
        await local.close()


@pytest.mark.parametrize("provider_type", [GoogleCalendar, MicrosoftCalendar])
async def test_credentialed_calendar_listing(provider_type):
    prefix = f"MOLECULE_TEST_{provider_type.prefix}_CALENDAR"
    access = os.getenv(f"{prefix}_ACCESS_TOKEN")
    if not access:
        pytest.skip(f"{prefix}_ACCESS_TOKEN is required for live calendar verification")
    provider = provider_type()
    try:
        result = await provider.list_calendars(
            {
                "accessToken": access,
                "refreshToken": os.getenv(f"{prefix}_REFRESH_TOKEN", ""),
            }
        )
        if not isinstance(result["data"], list):
            pytest.fail("The calendar service returned no calendar list")
    finally:
        await provider.close()
