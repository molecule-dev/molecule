"""Daily.co rooms, meeting tokens, and cloud recordings over REST."""

import math
import os
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import Self
from urllib.parse import urlencode

from molecule_api.bonds.account_http import (
    AccountHttp,
    as_text,
    object_data,
    path_segment,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.video_rooms import (
    CreateMeetingTokenOptions,
    CreateRoomOptions,
    Recording,
    RecordingStatus,
    Room,
    RoomCreated,
)

_STATUSES: dict[str, RecordingStatus] = {
    "finished": "ready",
    "ready": "ready",
    "in-progress": "processing",
    "processing": "processing",
    "failed": "failed",
    "canceled": "failed",
    "deleted": "deleted",
}


def _unix_seconds(stamp: datetime) -> int:
    return math.floor(stamp.replace(tzinfo=stamp.tzinfo or UTC).timestamp())


def _number(value: object) -> float | None:
    if (
        type(value) in (int, float)
        and isinstance(value, (int, float))
        and math.isfinite(value)
    ):
        return value
    return None


def _from_unix(value: object) -> datetime | None:
    number = _number(value)
    if number is None:
        return None
    try:
        return datetime.fromtimestamp(number, UTC)
    except (ValueError, OverflowError, OSError):
        return None


def _room(data: Mapping[str, object]) -> RoomCreated:
    result: RoomCreated = {
        "name": as_text(data.get("name")),
        "url": as_text(data.get("url")),
    }
    privacy = data.get("privacy")
    if privacy == "private" or privacy == "public":
        result["privacy"] = privacy
    config = object_data(data.get("config"))
    if expiry := _from_unix(config.get("exp")):
        result["expiresAt"] = expiry
    if isinstance(maximum := config.get("max_participants"), int) and not isinstance(
        maximum, bool
    ):
        result["maxParticipants"] = maximum
    if isinstance(recording := config.get("enable_recording"), str):
        result["recording"] = recording != "off"
    elif recording is None and "enable_recording" in config:
        result["recording"] = False
    return result


def _recording(data: Mapping[str, object]) -> Recording:
    result: Recording = {
        "id": as_text(data.get("id")),
        "roomName": as_text(data.get("room_name")),
    }
    if start := _from_unix(data.get("start_ts")):
        result["startedAt"] = start
    if (duration := _number(data.get("duration"))) is not None:
        result["duration"] = duration
    if isinstance(status := data.get("status"), str):
        result["status"] = _STATUSES.get(status, "processing")
    if isinstance(download := data.get("download_link"), str):
        result["downloadUrl"] = download
    return result


class DailyVideoRooms:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout_ms: float = 15_000,
    ) -> None:
        self._key = api_key
        self._api = AccountHttp(
            base_url or os.getenv("DAILY_CO_BASE_URL") or "https://api.daily.co/v1",
            timeout_ms,
            "Daily.co",
        )

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._api.close()

    def _headers(self, *, json: bool = False) -> dict[str, str]:
        key = os.getenv("DAILY_CO_API_KEY") if self._key is None else self._key
        if not key:
            raise VendorError(
                "MISSING_API_KEY", "Configure Daily.co with DAILY_CO_API_KEY."
            )
        headers = {"Authorization": f"Bearer {key}"}
        if json:
            headers["Content-Type"] = "application/json"
        return headers

    async def create_room(self, options: CreateRoomOptions) -> RoomCreated:
        body: dict[str, object] = {}
        properties: dict[str, object] = {}
        if "name" in options:
            body["name"] = options["name"]
        if "privacy" in options:
            body["privacy"] = options["privacy"]
        if "expiresAt" in options:
            properties["exp"] = _unix_seconds(options["expiresAt"])
        if "maxParticipants" in options:
            properties["max_participants"] = options["maxParticipants"]
        if "recording" in options:
            properties["enable_recording"] = "cloud" if options["recording"] else None
        if properties:
            body["properties"] = properties
        room = _room(
            await self._api.json(
                "POST", "/rooms", self._headers(json=True), encode_payload(body)
            )
        )
        if options.get("recording") is False:
            # Daily can omit enable_recording from the response after disabling it.
            room.setdefault("recording", False)
        return room

    async def delete_room(self, name: str) -> None:
        try:
            await self._api.send(
                "DELETE", f"/rooms/{path_segment(name)}", self._headers(), limit=0
            )
        except VendorError as error:
            if error.status != 404:
                raise

    async def get_room(self, name: str) -> Room | None:
        try:
            return _room(
                await self._api.json(
                    "GET", f"/rooms/{path_segment(name)}", self._headers()
                )
            )
        except VendorError as error:
            if error.status == 404:
                return None
            raise

    async def create_meeting_token(
        self, room_name: str, options: CreateMeetingTokenOptions | None = None
    ) -> str:
        options = options or {}
        properties: dict[str, object] = {"room_name": room_name}
        if "isOwner" in options:
            properties["is_owner"] = options["isOwner"]
        if "userName" in options:
            properties["user_name"] = options["userName"]
        if "expiresAt" in options:
            properties["exp"] = _unix_seconds(options["expiresAt"])
        response = await self._api.json(
            "POST",
            "/meeting-tokens",
            self._headers(json=True),
            encode_payload({"properties": properties}),
        )
        token = as_text(response.get("token"))
        if not token:
            raise VendorError(
                "UPSTREAM_ERROR", "Daily.co did not return a meeting token."
            )
        return token

    async def list_recordings(self, room_name: str) -> list[Recording]:
        query = urlencode({"room_name": room_name})
        data = await self._api.json("GET", f"/recordings?{query}", self._headers())
        rows = data.get("data")
        return (
            [_recording(row) for row in rows if isinstance(row, Mapping)]
            if isinstance(rows, list)
            else []
        )
