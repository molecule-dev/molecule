"""Persistent realtime rooms with membership roles and transport subscriptions."""

import hmac
import logging
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from inspect import isawaitable
from typing import Literal, NotRequired, TypedDict
from uuid import uuid4

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row
from molecule_api.realtime import Realtime

logger = logging.getLogger(__name__)
_ROOMS = "realtime_rooms"
_MEMBERS = "realtime_room_members"
type RoomRole = Literal["host", "guest"]


class CreateRoomOptions(TypedDict):
    ownerId: str
    kind: str
    id: NotRequired[str]
    capacity: NotRequired[int]
    joinCode: NotRequired[str]
    isPublic: NotRequired[bool]


class PersistedRoom(TypedDict):
    id: str
    ownerId: str
    kind: str
    capacity: NotRequired[int]
    joinCode: NotRequired[str]
    isPublic: bool
    createdAt: datetime


class RoomMember(TypedDict):
    roomId: str
    userId: str
    role: RoomRole
    joinedAt: datetime


class RoomEvent(TypedDict):
    roomId: str
    kind: str
    payload: object
    sentAt: datetime


class BroadcastOptions(TypedDict):
    kind: str
    payload: object
    sentAt: NotRequired[datetime]


type RoomEventHandler = Callable[[RoomEvent], None | Awaitable[None]]


class RoomError(Exception):
    """Base class for typed room failures."""


class RoomNotFoundError(RoomError):
    def __init__(self, room_id: str) -> None:
        self.room_id = room_id
        super().__init__(f"Room not found: {room_id}")


class RoomCapacityExceededError(RoomError):
    def __init__(self, room_id: str, capacity: int) -> None:
        self.room_id, self.capacity = room_id, capacity
        super().__init__(f"Room {room_id} is at capacity ({capacity})")


class InvalidJoinCodeError(RoomError):
    def __init__(self, room_id: str) -> None:
        self.room_id = room_id
        super().__init__(f"Invalid join code for room {room_id}")


class UnauthorizedRoomActionError(RoomError):
    def __init__(
        self, room_id: str, user_id: str, required_role: RoomRole | None = None
    ) -> None:
        self.room_id, self.user_id, self.required_role = room_id, user_id, required_role
        message = f"User {user_id} is not a member of room {room_id}"
        if required_role is not None:
            message = (
                f"User {user_id} is not authorised as {required_role} on room {room_id}"
            )
        super().__init__(message)


def channel_for(room_id: str) -> str:
    return f"realtime-rooms:{room_id}"


def _timestamp(value: datetime | str) -> datetime:
    return datetime.fromisoformat(value) if isinstance(value, str) else value


def _room(row: Row) -> PersistedRoom:
    result: PersistedRoom = {
        "id": row["id"],
        "kind": row["kind"],
        "ownerId": row["owner_id"],
        "isPublic": bool(row["is_public"]),
        "createdAt": _timestamp(row["created_at"]),
    }
    if row["capacity"] is not None:
        result["capacity"] = row["capacity"]
    if row["join_code"] is not None:
        result["joinCode"] = row["join_code"]
    return result


def _member(row: Row) -> RoomMember:
    return {
        "roomId": row["room_id"],
        "userId": row["user_id"],
        "role": row["role"],
        "joinedAt": _timestamp(row["joined_at"]),
    }


class RealtimeRooms:
    def __init__(self, store: DataStore, bonds: BondRegistry) -> None:
        self.store, self.realtime = store, Realtime(bonds)
        self._subscriptions: dict[str, dict[int, RoomEventHandler]] = {}
        self.realtime.on_message(self._receive)

    async def create_room(self, options: CreateRoomOptions) -> PersistedRoom:
        capacity = options.get("capacity")
        if capacity is not None and (type(capacity) is not int or capacity < 1):
            raise ValueError("Room capacity must be a positive integer")
        join_code = options.get("joinCode")
        if len(options["kind"]) > 64 or (join_code is not None and len(join_code) > 64):
            raise ValueError("Room kind and join code must be at most 64 characters")
        now = datetime.now(UTC)
        async with self.store.transaction():
            row = await self.store.create(
                _ROOMS,
                {
                    "id": options.get("id") or str(uuid4()),
                    "kind": options["kind"],
                    "owner_id": options["ownerId"],
                    "capacity": capacity,
                    "join_code": join_code,
                    "is_public": False if join_code else options.get("isPublic", True),
                    "created_at": now,
                },
            )
            await self.store.create(
                _MEMBERS,
                {
                    "room_id": row["id"],
                    "user_id": options["ownerId"],
                    "role": "host",
                    "joined_at": now,
                },
            )
            return _room(row)

    async def close_room(self, room_id: str) -> None:
        await self.store.delete(_ROOMS, id=room_id)

    async def join_room(
        self, room_id: str, user_id: str, join_code: str | None = None
    ) -> RoomMember:
        async with self.store.transaction():
            row = await self.store.find_one_for_update(_ROOMS, id=room_id)
            if row is None:
                raise RoomNotFoundError(room_id)
            expected = row["join_code"]
            if expected and not hmac.compare_digest(
                expected.encode(), (join_code or "").encode()
            ):
                raise InvalidJoinCodeError(room_id)
            existing = await self.store.find_one(
                _MEMBERS, room_id=room_id, user_id=user_id
            )
            if existing:
                return _member(existing)
            capacity = row["capacity"]
            if (
                capacity is not None
                and await self.store.count(_MEMBERS, room_id=room_id) >= capacity
            ):
                raise RoomCapacityExceededError(room_id, capacity)
            return _member(
                await self.store.create(
                    _MEMBERS,
                    {
                        "room_id": room_id,
                        "user_id": user_id,
                        "role": "guest",
                        "joined_at": datetime.now(UTC),
                    },
                )
            )

    async def leave_room(self, room_id: str, user_id: str) -> None:
        await self.store.delete(_MEMBERS, room_id=room_id, user_id=user_id)

    async def list_members(self, room_id: str) -> list[RoomMember]:
        rows = await self.store.find_many(
            _MEMBERS, room_id=room_id, order_by=("joined_at", "user_id"), limit=None
        )
        return [_member(row) for row in rows]

    async def assert_can_act(
        self, room_id: str, user_id: str, required_role: RoomRole | None = None
    ) -> RoomMember:
        row = await self.store.find_one(_MEMBERS, room_id=room_id, user_id=user_id)
        if row is None or (required_role == "host" and row["role"] != "host"):
            raise UnauthorizedRoomActionError(room_id, user_id, required_role)
        return _member(row)

    async def broadcast(self, room_id: str, options: BroadcastOptions) -> RoomEvent:
        sent_at = options.get("sentAt") or datetime.now(UTC)
        event: RoomEvent = {
            "roomId": room_id,
            "kind": options["kind"],
            "payload": options["payload"],
            "sentAt": sent_at,
        }
        await self.realtime.broadcast(
            channel_for(room_id),
            event["kind"],
            {
                "roomId": room_id,
                "payload": event["payload"],
                "sentAt": sent_at.astimezone(UTC)
                .isoformat(timespec="milliseconds")
                .replace("+00:00", "Z"),
            },
        )
        return event

    def subscribe(self, room_id: str, handler: RoomEventHandler) -> Callable[[], None]:
        handlers = self._subscriptions.setdefault(channel_for(room_id), {})
        identifier = id(handler)
        handlers[identifier] = handler

        def unsubscribe() -> None:
            channel = channel_for(room_id)
            current = self._subscriptions.get(channel)
            if current is handlers:
                handlers.pop(identifier, None)
                if not handlers:
                    self._subscriptions.pop(channel, None)

        return unsubscribe

    async def _receive(
        self, channel: str, _client_id: str, kind: str, data: object
    ) -> None:
        handlers = tuple(self._subscriptions.get(channel, {}).values())
        if not handlers:
            return
        fields = data if isinstance(data, Mapping) else {}
        stamp = fields.get("sentAt")
        try:
            sent_at = (
                _timestamp(stamp)
                if isinstance(stamp, (datetime, str))
                else datetime.now(UTC)
            )
        except ValueError:
            sent_at = datetime.now(UTC)
        event: RoomEvent = {
            "roomId": channel.removeprefix("realtime-rooms:"),
            "kind": kind,
            "payload": fields.get("payload", data),
            "sentAt": sent_at,
        }
        for handler in handlers:
            try:
                result = handler(event)
                if isawaitable(result):
                    await result
            except Exception:  # noqa: BLE001 - one app subscription cannot break delivery to others
                logger.warning("Realtime room subscription failed")
