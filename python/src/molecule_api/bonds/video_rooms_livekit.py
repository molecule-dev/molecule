"""LiveKit Twirp room management and room-scoped signed join tokens."""

import math
import os
import time
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Self
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import jwt

from molecule_api.bonds.account_http import AccountHttp, as_text, object_data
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

_DEFAULT_JOIN_TTL = 6 * 60 * 60
_EGRESS_ENUM: dict[str, RecordingStatus] = {
    "3": "ready",
    "EGRESS_COMPLETE": "ready",
    "4": "failed",
    "EGRESS_FAILED": "failed",
    "5": "failed",
    "EGRESS_ABORTED": "failed",
    "6": "failed",
    "EGRESS_LIMIT_REACHED": "failed",
}
type Egress = Mapping[str, object] | Callable[[str], Mapping[str, object] | None]


def _field(data: Mapping[str, object], camel: str, snake: str) -> object:
    return data.get(camel, data.get(snake))


def _number(value: object) -> float | None:
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (ValueError, OverflowError):
        return None
    return parsed if math.isfinite(parsed) else None


def _timestamp(value: object) -> datetime | None:
    seconds = _number(value)
    if not seconds:
        return None
    # The JSON proto can carry an int64 nanosecond epoch as a decimal string.
    if abs(seconds) > 1e14:
        seconds /= 1e9
    try:
        return datetime.fromtimestamp(seconds, UTC)
    except (ValueError, OverflowError, OSError):
        return None


def _room(data: Mapping[str, object], ws_url: str) -> RoomCreated:
    result: RoomCreated = {"name": as_text(data.get("name")), "url": ws_url}
    if (
        maximum := _number(_field(data, "maxParticipants", "max_participants"))
    ) and maximum > 0:
        result["maxParticipants"] = int(maximum)
    active = _field(data, "activeRecording", "active_recording")
    if active is None or isinstance(active, bool):
        result["recording"] = bool(active)
    return result


def _recording(data: Mapping[str, object]) -> Recording:
    result: Recording = {
        "id": as_text(_field(data, "egressId", "egress_id")),
        "roomName": as_text(_field(data, "roomName", "room_name")),
        "status": _EGRESS_ENUM.get(str(data.get("status")), "processing"),
    }
    if start := _timestamp(_field(data, "startedAt", "started_at")):
        result["startedAt"] = start
    files = _field(data, "fileResults", "file_results")
    file = object_data(files[0]) if isinstance(files, list) and files else {}
    if location := as_text(file.get("location")):
        result["downloadUrl"] = location
    if duration := _number(file.get("duration")):
        result["duration"] = duration / 1e9
    return result


def _host_urls(host: str) -> tuple[str, str]:
    parts = urlsplit(host if "://" in host else f"https://{host}")
    match parts.scheme:
        case "https" | "wss":
            http, ws = "https", "wss"
        case "http" | "ws":
            http, ws = "http", "ws"
        case _:
            raise ValueError("LiveKit host requires an HTTP or WebSocket scheme.")
    return urlunsplit(parts._replace(scheme=http)).rstrip("/"), urlunsplit(
        parts._replace(scheme=ws)
    ).rstrip("/")


class LiveKitVideoRooms:
    def __init__(
        self,
        *,
        host: str | None = None,
        api_key: str | None = None,
        api_secret: str | None = None,
        default_token_ttl: int = _DEFAULT_JOIN_TTL,
        recording_egress: Egress | None = None,
        timeout_ms: float = 15_000,
        now: Callable[[], float] = time.time,
    ) -> None:
        if type(default_token_ttl) is not int or default_token_ttl < 1:
            raise ValueError("LiveKit token TTL must be a positive integer.")
        self._host = host
        self._key = api_key
        self._secret = api_secret
        self._ttl = default_token_ttl
        self._egress = recording_egress
        self._timeout = timeout_ms
        self._now = now
        self._api: AccountHttp | None = None
        self._ws_url: str | None = None

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        if self._api is not None:
            await self._api.close()

    def _client(self) -> tuple[AccountHttp, str]:
        if self._api is None or self._ws_url is None:
            host = self._host if self._host is not None else os.getenv("LIVEKIT_URL")
            if not host:
                raise VendorError(
                    "MISSING_API_KEY", "Configure the LiveKit host with LIVEKIT_URL."
                )
            http_url, ws_url = _host_urls(host)
            self._api = AccountHttp(http_url, self._timeout, "LiveKit")
            self._ws_url = ws_url
        return self._api, self._ws_url

    def _token(
        self,
        video: Mapping[str, object],
        ttl: int,
        *,
        name: str | None = None,
        identity: str | None = None,
    ) -> str:
        key = self._key if self._key is not None else os.getenv("LIVEKIT_API_KEY")
        secret = (
            self._secret
            if self._secret is not None
            else os.getenv("LIVEKIT_API_SECRET")
        )
        if not key or not secret:
            raise VendorError(
                "MISSING_API_KEY", "Configure LIVEKIT_API_KEY and LIVEKIT_API_SECRET."
            )
        now = math.floor(self._now())
        claims: dict[str, object] = {
            "iss": key,
            "video": video,
            "nbf": now,
            "exp": now + ttl,
        }
        if identity is not None:
            claims["sub"] = identity
        if name is not None:
            claims["name"] = name
        return jwt.encode(claims, secret, algorithm="HS256")

    def _expires_in(self, expires: datetime | None) -> int | None:
        if expires is None:
            return None
        stamp = expires.replace(tzinfo=expires.tzinfo or UTC).timestamp()
        return max(1, math.floor(stamp - self._now()))

    async def _request(
        self, service: str, operation: str, grant: str, data: Mapping[str, object]
    ) -> Mapping[str, object]:
        api, _ = self._client()
        token = self._token({grant: True}, 600)
        return await api.json(
            "POST",
            f"/twirp/livekit.{service}/{operation}",
            {"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            encode_payload(data),
        )

    async def create_room(self, options: CreateRoomOptions) -> RoomCreated:
        if options.get("privacy") == "public":
            raise ValueError(
                "LiveKit rooms require a meeting token. Use private room privacy."
            )
        name = options.get("name") or f"room-{uuid4().hex}"
        expires = options.get("expiresAt")
        payload: dict[str, object] = {"name": name}
        if "maxParticipants" in options:
            payload["maxParticipants"] = options["maxParticipants"]
        if (ttl := self._expires_in(expires)) is not None:
            payload["emptyTimeout"] = ttl
        if options.get("recording"):
            egress = self._egress(name) if callable(self._egress) else self._egress
            if not egress:
                raise ValueError(
                    "LiveKit recording requires an egress output configuration."
                )
            payload["egress"] = egress
        data = await self._request("RoomService", "CreateRoom", "roomCreate", payload)
        result = _room(data, self._client()[1])
        result["privacy"] = "private"
        if expires is not None:
            result["expiresAt"] = expires
        if options.get("recording"):
            result["recording"] = True
        token_options: CreateMeetingTokenOptions = {"isOwner": True}
        if expires is not None:
            token_options["expiresAt"] = expires
        result["token"] = await self.create_meeting_token(name, token_options)
        return result

    async def delete_room(self, name: str) -> None:
        try:
            await self._request(
                "RoomService", "DeleteRoom", "roomCreate", {"room": name}
            )
        except VendorError as error:
            if error.status != 404:
                raise

    async def get_room(self, name: str) -> Room | None:
        data = await self._request(
            "RoomService", "ListRooms", "roomList", {"names": [name]}
        )
        rows = data.get("rooms")
        if isinstance(rows, list):
            for row in rows:
                if isinstance(row, Mapping) and row.get("name") == name:
                    return _room(row, self._client()[1])
        return None

    async def create_meeting_token(
        self, room_name: str, options: CreateMeetingTokenOptions | None = None
    ) -> str:
        options = options or {}
        name = options.get("userName")
        owner = options.get("isOwner") is True
        ttl = self._expires_in(options.get("expiresAt")) or self._ttl
        return self._token(
            {
                "room": room_name,
                "roomJoin": True,
                "roomAdmin": owner,
                "canPublish": True,
                "canSubscribe": True,
                "canPublishData": True,
                "canUpdateOwnMetadata": owner,
            },
            ttl,
            name=name,
            identity=name or str(uuid4()),
        )

    async def list_recordings(self, room_name: str) -> list[Recording]:
        data = await self._request(
            "Egress", "ListEgress", "roomRecord", {"roomName": room_name}
        )
        rows = data.get("items")
        return (
            [_recording(row) for row in rows if isinstance(row, Mapping)]
            if isinstance(rows, list)
            else []
        )
