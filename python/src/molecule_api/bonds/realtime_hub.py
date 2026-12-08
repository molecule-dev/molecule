"""Room membership and the Molecule protocol shared by realtime transports."""

import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from inspect import isawaitable
from uuid import uuid4

from molecule_api.realtime import (
    ConnectionHandler,
    DisconnectionHandler,
    JoinGuard,
    JoinRequest,
    MessageHandler,
    Presence,
    Room,
    RoomOptions,
)

logger = logging.getLogger(__name__)
type SendEvent = Callable[[str, object], Awaitable[None]]
type CloseClient = Callable[[], Awaitable[None]]


@dataclass
class ConnectedClient:
    send: SendEvent
    close: CloseClient
    auth: Mapping[str, object]
    headers: Mapping[str, str | list[str]]
    rooms: dict[str, None] = field(default_factory=dict)


@dataclass
class RoomState:
    name: str
    options: RoomOptions
    members: dict[str, Presence] = field(default_factory=dict)


class RealtimeHub:
    """Track server-created and client-joined rooms for one ASGI application."""

    _retain_managed_rooms_on_disconnect = False

    def __init__(self) -> None:
        self._rooms: dict[str, RoomState] = {}
        self._protocol_rooms: dict[str, dict[str, Presence]] = {}
        self._clients: dict[str, ConnectedClient] = {}
        self._connection: list[ConnectionHandler] = []
        self._disconnection: list[DisconnectionHandler] = []
        self._message: list[MessageHandler] = []
        self._guards: list[JoinGuard] = []
        self._counter = 0
        self._closed = False

    async def create_room(self, name: str, options: RoomOptions | None = None) -> Room:
        self._counter += 1
        identifier = f"room_{self._counter}"
        state = RoomState(name, options.copy() if options else {})
        self._rooms[identifier] = state
        return self._managed_row(identifier, state)

    async def join_room(self, room_id: str, client_id: str) -> None:
        state = self._rooms.get(room_id)
        if state is None:
            raise LookupError(f"Room {room_id!r} does not exist")
        if client_id in state.members:
            return
        cap = state.options.get("maxClients")
        if cap and len(state.members) >= cap:
            raise ValueError(f"Room {room_id!r} is full")
        state.members[client_id] = {
            "clientId": client_id,
            "joinedAt": datetime.now(UTC),
        }

    async def leave_room(self, room_id: str, client_id: str) -> None:
        state = self._rooms.get(room_id)
        if state is None:
            raise LookupError(f"Room {room_id!r} does not exist")
        if (
            state.members.pop(client_id, None) is not None
            and not state.members
            and not state.options.get("persistent")
        ):
            self._rooms.pop(room_id)

    def _members(self, room: str) -> dict[str, Presence]:
        if room in self._rooms:
            return self._rooms[room].members
        if room in self._protocol_rooms:
            return self._protocol_rooms[room]
        raise LookupError(f"Room {room!r} does not exist")

    async def _broadcast(
        self, members: Sequence[str], event: str, data: object
    ) -> None:
        for client_id in members:
            client = self._clients.get(client_id)
            if client:
                try:
                    await client.send(event, data)
                except (ConnectionError, OSError, RuntimeError):
                    logger.debug(
                        "Realtime delivery ended before an event could be sent"
                    )

    async def broadcast(self, room_id: str, event: str, data: object) -> None:
        await self._broadcast(tuple(self._members(room_id)), event, data)

    async def send_to(self, client_id: str, event: str, data: object) -> None:
        client = self._clients.get(client_id)
        if client is None:
            raise LookupError("Realtime client is not connected")
        await client.send(event, data)

    @staticmethod
    def _managed_row(identifier: str, state: RoomState) -> Room:
        row: Room = {
            "id": identifier,
            "name": state.name,
            "clients": list(state.members),
        }
        if "metadata" in state.options:
            row["metadata"] = dict(state.options["metadata"])
        return row

    async def get_presence(self, room_id: str) -> list[Presence]:
        return [presence.copy() for presence in self._members(room_id).values()]

    async def get_rooms(self) -> list[Room]:
        managed = [self._managed_row(key, value) for key, value in self._rooms.items()]
        return managed + [
            {"id": key, "name": key, "clients": list(members)}
            for key, members in self._protocol_rooms.items()
        ]

    def on_message(self, handler: MessageHandler) -> None:
        self._message.append(handler)

    def on_connection(self, handler: ConnectionHandler) -> None:
        self._connection.append(handler)

    def on_disconnection(self, handler: DisconnectionHandler) -> None:
        self._disconnection.append(handler)

    def on_join_request(self, guard: JoinGuard) -> None:
        self._guards.append(guard)

    async def _notify[**Args](
        self,
        handler: Callable[Args, None | Awaitable[None]],
        *args: Args.args,
        **kwargs: Args.kwargs,
    ) -> None:
        try:
            result = handler(*args, **kwargs)
            if isawaitable(result):
                await result
        except Exception:  # noqa: BLE001 - handler details may contain request credentials
            logger.warning("Realtime event handler failed")

    async def connect(
        self,
        client: ConnectedClient,
        *,
        address: str | None = None,
        before_handlers: bool = False,
        identifier: str | None = None,
    ) -> str:
        if self._closed:
            raise RuntimeError("Realtime provider is closed")
        identifier = identifier or str(uuid4())
        if identifier in self._clients:
            raise RuntimeError("Realtime client is already connected")
        self._clients[identifier] = client
        if not before_handlers:
            await self.connected(identifier, address)
        return identifier

    async def connected(self, client_id: str, address: str | None = None) -> None:
        for handler in tuple(self._connection):
            await self._notify(handler, client_id, {"remoteAddress": address})

    def get_client(self, identifier: str) -> ConnectedClient | None:
        return self._clients.get(identifier)

    async def _presence(self, room: str) -> None:
        members = tuple(self._protocol_rooms.get(room, {}))
        await self._broadcast(
            members,
            "molecule:presence",
            {
                "room": room,
                "presence": [{"clientId": client} for client in members],
            },
        )

    async def join_by_name(self, identifier: str, room: str) -> None:
        client = self._clients.get(identifier)
        if client is None:
            return
        request: JoinRequest = {
            "clientId": identifier,
            "room": room,
            "auth": client.auth,
            "headers": client.headers,
        }
        reason = await self._deny_reason(request) if room else "invalid payload"
        if self._clients.get(identifier) is not client:
            return
        if reason:
            await client.send("molecule:join-denied", {"room": room, "reason": reason})
            return
        members = self._protocol_rooms.setdefault(room, {})
        prior = identifier in members
        if not prior:
            members[identifier] = {
                "clientId": identifier,
                "joinedAt": datetime.now(UTC),
            }
            client.rooms[room] = None
        await client.send("molecule:joined", {"room": room})
        if not prior:
            await self._presence(room)

    async def _deny_reason(self, request: JoinRequest) -> str | None:
        for guard in tuple(self._guards):
            try:
                outcome = guard(request)
                if not (await outcome if isawaitable(outcome) else outcome):
                    return "denied"
            except Exception:  # noqa: BLE001 - fail closed without logging handshake information
                logger.warning("Realtime join guard failed")
                return "guard error"
        return None

    def _remove_from_protocol(
        self, client_id: str, client: ConnectedClient, room: str
    ) -> bool:
        members = self._protocol_rooms.get(room)
        client.rooms.pop(room, None)
        if members is None or members.pop(client_id, None) is None:
            return False
        if not members:
            self._protocol_rooms.pop(room, None)
        return True

    async def disconnect(self, client_id: str, reason: str) -> None:
        client = self._clients.pop(client_id, None)
        if not client:
            return
        if self._retain_managed_rooms_on_disconnect:
            for state in self._rooms.values():
                state.members.pop(client_id, None)
        else:
            for room_id in tuple(self._rooms):
                await self.leave_room(room_id, client_id)
        for room in tuple(client.rooms):
            if self._remove_from_protocol(client_id, client, room):
                await self._presence(room)
        for handler in tuple(self._disconnection):
            await self._notify(handler, client_id, reason)

    async def _emit(self, room: str, identifier: str, event: str, data: object) -> None:
        for handler in tuple(self._message):
            await self._notify(handler, room, identifier, event, data)

    async def receive(
        self,
        identifier: str,
        packet: Mapping[str, object],
        *,
        http: bool = False,
    ) -> tuple[int, str] | None:
        client = self._clients.get(identifier)
        if client is None:
            return 404, "Unknown clientId"
        event = packet.get("event", "message")
        data = packet.get("data")
        if not isinstance(event, str) or not event:
            return 400, "Invalid event"
        if not event.startswith("molecule:"):
            rooms = [
                key for key, state in self._rooms.items() if identifier in state.members
            ]
            requested_room = packet.get("room")
            for room_id in dict.fromkeys([*rooms, *client.rooms]):
                if not requested_room or requested_room == room_id:
                    await self._emit(room_id, identifier, event, data)
            return None
        values = data if isinstance(data, Mapping) else {}
        room = values.get("room")
        if event == "molecule:join":
            if http and (not isinstance(room, str) or not room):
                return 400, "Invalid room"
            await self.join_by_name(identifier, room if isinstance(room, str) else "")
        elif event == "molecule:leave":
            if not isinstance(room, str) or not room:
                return 400, "Invalid room"
            changed = self._remove_from_protocol(identifier, client, room)
            await client.send("molecule:left", {"room": room})
            if changed:
                await self._presence(room)
        elif event == "molecule:room-send":
            inner = values.get("event")
            if (
                not isinstance(room, str)
                or not room
                or not isinstance(inner, str)
                or not inner
            ):
                return 400, "Invalid room message"
            if room not in client.rooms:
                return 403, "Client has not joined the room"
            await self._emit(room, identifier, inner, values.get("data"))
        else:
            return 400, "Unknown realtime event"
        return None

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        clients = tuple(self._clients.items())
        self._rooms.clear()
        self._protocol_rooms.clear()
        for identifier, client in clients:
            try:
                await client.close()
            except (ConnectionError, OSError, RuntimeError):
                logger.debug("Realtime transport already closed")
            await self.disconnect(identifier, "provider closed")
        self._connection.clear()
        self._disconnection.clear()
        self._message.clear()
        self._guards.clear()
