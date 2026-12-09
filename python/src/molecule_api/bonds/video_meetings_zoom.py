"""Zoom video meetings with account OAuth or an application token resolver."""

import asyncio
import base64
import math
import os
import time
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from inspect import isawaitable
from typing import Self, cast
from urllib.parse import urlencode, urlsplit

from molecule_api.bonds.account_http import (
    AccountHttp,
    as_text,
    object_data,
    path_segment,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.video_meetings import (
    CreateMeetingOptions,
    ListMeetingsOptions,
    Meeting,
    MeetingPage,
    MeetingSettings,
    MeetingType,
    UpdateMeetingOptions,
)

_MEETING_TYPES: dict[int, MeetingType] = {
    1: "instant",
    2: "scheduled",
    3: "recurring",
    8: "recurring",
}
_CREATE_TYPES = {"instant": 1, "scheduled": 2, "recurring": 8}
_SETTINGS = {
    "hostVideo": "host_video",
    "participantVideo": "participant_video",
    "joinBeforeHost": "join_before_host",
    "muteUponEntry": "mute_upon_entry",
    "waitingRoom": "waiting_room",
    "autoRecording": "auto_recording",
}
_FIELDS = {
    "topic": "topic",
    "agenda": "agenda",
    "password": "password",
    "timezone": "timezone",
    "durationMinutes": "duration",
}
type TokenResolver = Callable[[], str | Awaitable[str]]


def _instant(value: datetime) -> datetime:
    return value.replace(tzinfo=value.tzinfo or UTC).astimezone(UTC)


def _wire_meeting(
    options: Mapping[str, object], *, create: bool = False
) -> dict[str, object]:
    body = {wire: options[key] for key, wire in _FIELDS.items() if key in options}
    start = options.get("startTime")
    if isinstance(start, datetime):
        body["start_time"] = (
            _instant(start).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        )
    if create:
        body["type"] = _CREATE_TYPES.get(
            as_text(options.get("type")), 2 if start is not None else 1
        )
    settings = object_data(options.get("settings"))
    wire_settings = {
        vendor: settings[key] for key, vendor in _SETTINGS.items() if key in settings
    }
    wire_settings.update(object_data(settings.get("extra")))
    if wire_settings:
        body["settings"] = wire_settings
    return body


def _from_wire(data: Mapping[str, object]) -> Meeting:
    raw_id = data.get("id")
    identifier = str(raw_id) if type(raw_id) in (str, int) else ""
    meeting: dict[str, object] = {
        "id": identifier,
        "topic": as_text(data.get("topic")),
        "joinUrl": as_text(data.get("join_url")),
    }
    if raw_id is not None:
        meeting["meetingCode"] = identifier
    for key, vendor in (
        ("startUrl", "start_url"),
        ("password", "password"),
        ("agenda", "agenda"),
        ("timezone", "timezone"),
    ):
        if isinstance(value := data.get(vendor), str):
            meeting[key] = value
    if isinstance(start := data.get("start_time"), str):
        try:
            meeting["startTime"] = _instant(datetime.fromisoformat(start))
        except (ValueError, OverflowError):
            pass
    if isinstance(duration := data.get("duration"), int) and not isinstance(
        duration, bool
    ):
        meeting["durationMinutes"] = duration
    if (
        isinstance(kind := data.get("type"), int)
        and not isinstance(kind, bool)
        and kind in _MEETING_TYPES
    ):
        meeting["type"] = _MEETING_TYPES[kind]
    settings = object_data(data.get("settings"))
    if settings:
        normalized: dict[str, object] = {
            key: settings[vendor]
            for key, vendor in _SETTINGS.items()
            if vendor in settings
        }
        extras = {
            key: value
            for key, value in settings.items()
            if key not in _SETTINGS.values()
        }
        if extras:
            normalized["extra"] = extras
        meeting["settings"] = cast(MeetingSettings, normalized)
    return cast(Meeting, meeting)


class ZoomVideoMeetings:
    def __init__(
        self,
        *,
        account_id: str | None = None,
        client_id: str | None = None,
        client_secret: str | None = None,
        access_token: TokenResolver | None = None,
        base_url: str | None = None,
        oauth_url: str | None = None,
        timeout_ms: float = 15_000,
        now: Callable[[], float] = time.monotonic,
    ) -> None:
        self._account = account_id
        self._client = client_id
        self._secret = client_secret
        self._resolver = access_token
        self._now = now
        self._api = AccountHttp(
            base_url or os.getenv("ZOOM_BASE_URL") or "https://api.zoom.us/v2",
            timeout_ms,
            "Zoom",
        )
        token_url = (
            oauth_url or os.getenv("ZOOM_OAUTH_URL") or "https://zoom.us/oauth/token"
        )
        parts = urlsplit(token_url)
        if parts.query or parts.fragment:
            raise ValueError("Zoom OAuth URL must not have a query or fragment.")
        self._oauth = AccountHttp(
            f"{parts.scheme}://{parts.netloc}", timeout_ms, "Zoom OAuth"
        )
        self._oauth_path = parts.path or "/"
        self._token: str | None = None
        self._expires = 0.0
        self._lock = asyncio.Lock()

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._api.close()
        await self._oauth.close()

    async def _bearer(self) -> str:
        if self._resolver is not None:
            resolved = self._resolver()
            return await resolved if isawaitable(resolved) else resolved
        async with self._lock:
            if self._token and self._now() < self._expires:
                return self._token
            account = (
                self._account
                if self._account is not None
                else os.getenv("ZOOM_ACCOUNT_ID")
            )
            client = (
                self._client
                if self._client is not None
                else os.getenv("ZOOM_CLIENT_ID")
            )
            secret = (
                self._secret
                if self._secret is not None
                else os.getenv("ZOOM_CLIENT_SECRET")
            )
            if not account or not client or not secret:
                raise VendorError(
                    "MISSING_API_KEY",
                    "Configure Zoom account OAuth credentials or an access token resolver.",
                )
            basic = base64.b64encode(f"{client}:{secret}".encode()).decode("ascii")
            query = urlencode(
                {"grant_type": "account_credentials", "account_id": account}
            )
            result = await self._oauth.json(
                "POST",
                f"{self._oauth_path}?{query}",
                {
                    "Authorization": f"Basic {basic}",
                    "Content-Type": "application/x-www-form-urlencoded",
                },
            )
            token = as_text(result.get("access_token"))
            if not token:
                raise VendorError(
                    "UPSTREAM_ERROR",
                    "Zoom OAuth response did not include an access token.",
                )
            expires = result.get("expires_in")
            if (
                not isinstance(expires, (int, float))
                or isinstance(expires, bool)
                or not math.isfinite(expires)
            ):
                expires = 3300
            self._token = token
            self._expires = self._now() + max(0, expires - 60)
            return token

    async def _headers(self, *, json: bool = False) -> dict[str, str]:
        headers = {"Authorization": f"Bearer {await self._bearer()}"}
        if json:
            headers["Content-Type"] = "application/json"
        return headers

    async def create_meeting(
        self, options: CreateMeetingOptions, user_id: str = "me"
    ) -> Meeting:
        response = await self._api.json(
            "POST",
            f"/users/{path_segment(user_id)}/meetings",
            await self._headers(json=True),
            encode_payload(_wire_meeting(options, create=True)),
        )
        return _from_wire(response)

    async def get_meeting(self, meeting_id: str) -> Meeting | None:
        headers = await self._headers()
        try:
            response = await self._api.json(
                "GET", f"/meetings/{path_segment(meeting_id)}", headers
            )
        except VendorError as error:
            if error.status == 404:
                return None
            raise
        return _from_wire(response)

    async def update_meeting(
        self, meeting_id: str, patch: UpdateMeetingOptions
    ) -> Meeting:
        path = f"/meetings/{path_segment(meeting_id)}"
        await self._api.send(
            "PATCH",
            path,
            await self._headers(json=True),
            encode_payload(_wire_meeting(patch)),
            limit=0,
        )
        return _from_wire(await self._api.json("GET", path, await self._headers()))

    async def delete_meeting(self, meeting_id: str) -> None:
        headers = await self._headers()
        try:
            await self._api.send(
                "DELETE",
                f"/meetings/{path_segment(meeting_id)}",
                headers,
                limit=0,
            )
        except VendorError as error:
            if error.status != 404:
                raise

    async def list_meetings(
        self, user_id: str, options: ListMeetingsOptions | None = None
    ) -> MeetingPage:
        options = options or {}
        kind = options.get("type", "scheduled")
        query = {
            "type": {"instant": "live", "live": "live", "upcoming": "upcoming"}.get(
                kind, "scheduled"
            )
        }
        if "pageSize" in options:
            query["page_size"] = str(options["pageSize"])
        if "pageToken" in options:
            query["next_page_token"] = options["pageToken"]
        response = await self._api.json(
            "GET",
            f"/users/{path_segment(user_id)}/meetings?{urlencode(query)}",
            await self._headers(),
        )
        rows = response.get("meetings")
        page: MeetingPage = {
            "meetings": [_from_wire(row) for row in rows if isinstance(row, Mapping)]
            if isinstance(rows, list)
            else []
        }
        if token := as_text(response.get("next_page_token")):
            page["nextPageToken"] = token
        return page
