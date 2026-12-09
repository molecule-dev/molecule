"""Yjs-compatible room documents and awareness over a caller-owned transport."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from inspect import isawaitable
from typing import TYPE_CHECKING, TypedDict

from molecule_api.realtime import (
    ConnectionHandler,
    DisconnectionHandler,
    MessageHandler,
    Presence,
    Room,
    RoomOptions,
)

if TYPE_CHECKING:
    from pycrdt import Awareness, Doc

YJS_UPDATE_EVENT = "yjs:update"
YJS_AWARENESS_EVENT = "yjs:awareness"


class YjsMessage(TypedDict):
    roomId: str
    clientId: str
    event: str
    data: object


type YjsSend = Callable[[YjsMessage], None | Awaitable[None]]


def client_id_to_awareness_id(client_id: str) -> int:
    encoded = client_id.encode("utf-16-le", errors="surrogatepass")
    result = 2166136261
    for offset in range(0, len(encoded), 2):
        codepoint = int.from_bytes(encoded[offset : offset + 2], "little")
        result = ((result ^ codepoint) * 16777619) & 0xFFFFFFFF
    return result


def _binary(data: object, event: str) -> bytes:
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise TypeError(f'Event "{event}" requires a binary update')
    return bytes(data)


@dataclass
class YjsRoom:
    name: str
    options: RoomOptions
    doc: "Doc"
    awareness: "Awareness"
    awareness_updates: asyncio.Task[None]
    members: dict[str, Presence] = field(default_factory=dict)
    awareness_ids: dict[str, dict[int, None]] = field(default_factory=dict)

    def row(self, room_id: str) -> Room:
        room: Room = {"id": room_id, "name": self.name, "clients": list(self.members)}
        if "metadata" in self.options:
            room["metadata"] = dict(self.options["metadata"])
        return room

    def apply_awareness(self, update: bytes, client_id: str) -> None:
        touched: dict[int, None] = {}

        def observe(topic: str, changes: tuple[dict[str, list[int]], object]) -> None:
            if topic == "update":
                for identifier in changes[0]["added"] + changes[0]["updated"]:
                    touched[identifier] = None

        subscription = self.awareness.observe(observe)
        try:
            self.awareness.apply_awareness_update(update, client_id)
        finally:
            self.awareness.unobserve(subscription)
        if touched:
            self.awareness_ids.setdefault(client_id, {}).update(touched)

    def client_awareness(self, client_id: str) -> dict[str, object] | None:
        for identifier in (
            *self.awareness_ids.get(client_id, {}),
            client_id_to_awareness_id(client_id),
        ):
            state = self.awareness.states.get(identifier)
            if state is not None:
                return state
        return None

    def remove_awareness(self, client_id: str) -> bytes | None:
        identifiers = self.awareness_ids.pop(client_id, {})
        identifiers[client_id_to_awareness_id(client_id)] = None
        live = [
            identifier
            for identifier in identifiers
            if identifier in self.awareness.states
        ]
        if not live:
            return None
        self.awareness.remove_awareness_states(live, client_id)
        return self.awareness.encode_awareness_update(live)

    async def close(self) -> None:
        self.awareness_updates.cancel()
        await asyncio.gather(self.awareness_updates, return_exceptions=True)
        self.awareness.set_local_state(None)


class YjsRealtime:
    """Keep in-memory Yjs documents. The transport authenticates inbound clients."""

    def __init__(
        self,
        transport: YjsSend | None = None,
        *,
        generate_room_id: Callable[[], str] | None = None,
    ) -> None:
        self._transport = transport
        self._generate_room_id = generate_room_id
        self._counter = 0
        self._rooms: dict[str, YjsRoom] = {}
        self._clients: dict[str, None] = {}
        self._outbound: list[YjsMessage] = []
        self._message: list[MessageHandler] = []
        self._connection: list[ConnectionHandler] = []
        self._disconnection: list[DisconnectionHandler] = []

    @classmethod
    def from_environment(cls) -> "YjsRealtime":
        return cls()

    def _room(self, room_id: str) -> YjsRoom:
        room = self._rooms.get(room_id)
        if room is None:
            raise LookupError(f'Room "{room_id}" does not exist')
        return room

    async def _connect(self, client_id: str) -> None:
        if client_id in self._clients:
            return
        self._clients[client_id] = None
        for handler in tuple(self._connection):
            result = handler(client_id, {})
            if isawaitable(result):
                await result

    async def _deliver(self, room: str, client: str, event: str, data: object) -> None:
        message: YjsMessage = {
            "roomId": room,
            "clientId": client,
            "event": event,
            "data": data,
        }
        if self._transport is None:
            self._outbound.append(message)
        else:
            result = self._transport(message)
            if isawaitable(result):
                await result

    async def _fanout(
        self, room_id: str, event: str, data: object, *, exclude: str | None = None
    ) -> None:
        for client in tuple(self._room(room_id).members):
            if client != exclude:
                await self._deliver(room_id, client, event, data)

    async def create_room(self, name: str, options: RoomOptions | None = None) -> Room:
        from pycrdt import Awareness, Doc

        self._counter += 1
        room_id = (
            self._generate_room_id()
            if self._generate_room_id
            else f"room_{self._counter}"
        )
        if room_id in self._rooms:
            raise ValueError(f'Room "{room_id}" already exists')
        doc: Doc = Doc()
        awareness = Awareness(doc)
        updates = asyncio.create_task(awareness.start())
        room = YjsRoom(name, options.copy() if options else {}, doc, awareness, updates)
        self._rooms[room_id] = room
        return room.row(room_id)

    async def join_room(self, room_id: str, client_id: str) -> None:
        room = self._room(room_id)
        capacity = room.options.get("maxClients")
        if capacity and len(room.members) >= capacity:
            raise ValueError(f'Room "{room_id}" is full (max {capacity})')
        if client_id in room.members:
            return
        room.members[client_id] = {"clientId": client_id, "joinedAt": datetime.now(UTC)}
        await self._connect(client_id)
        await self._deliver(room_id, client_id, YJS_UPDATE_EVENT, room.doc.get_update())
        peers = [peer for peer in room.awareness.states if peer != room.doc.client_id]
        if peers:
            await self._deliver(
                room_id,
                client_id,
                YJS_AWARENESS_EVENT,
                room.awareness.encode_awareness_update(peers),
            )

    async def leave_room(self, room_id: str, client_id: str) -> None:
        room = self._room(room_id)
        if room.members.pop(client_id, None) is None:
            return
        removal = room.remove_awareness(client_id)
        if removal is not None:
            await self._fanout(room_id, YJS_AWARENESS_EVENT, removal, exclude=client_id)
        if not room.members and not room.options.get("persistent"):
            self._rooms.pop(room_id)
            await room.close()

    async def broadcast(self, room_id: str, event: str, data: object) -> None:
        room = self._room(room_id)
        if event == YJS_UPDATE_EVENT:
            room.doc.apply_update(_binary(data, event))
        elif event == YJS_AWARENESS_EVENT:
            room.awareness.apply_awareness_update(_binary(data, event), "broadcast")
        await self._fanout(room_id, event, data)

    async def send_to(self, client_id: str, event: str, data: object) -> None:
        if client_id not in self._clients:
            raise LookupError(f'Client "{client_id}" is not connected')
        room = next(
            (
                identifier
                for identifier, state in self._rooms.items()
                if client_id in state.members
            ),
            "",
        )
        await self._deliver(room, client_id, event, data)

    def on_message(self, handler: MessageHandler) -> None:
        self._message.append(handler)

    def on_connection(self, handler: ConnectionHandler) -> None:
        self._connection.append(handler)

    def on_disconnection(self, handler: DisconnectionHandler) -> None:
        self._disconnection.append(handler)

    async def get_presence(self, room_id: str) -> list[Presence]:
        room = self._room(room_id)
        result: list[Presence] = []
        for client, stored in room.members.items():
            info = stored.copy()
            awareness = room.client_awareness(client)
            if awareness is not None:
                info["metadata"] = {**info.get("metadata", {}), "awareness": awareness}
            result.append(info)
        return result

    async def get_rooms(self) -> list[Room]:
        return [state.row(identifier) for identifier, state in self._rooms.items()]

    async def close(self) -> None:
        rooms, self._rooms = self._rooms, {}
        clients, self._clients = self._clients, {}
        disconnect, self._disconnection = self._disconnection, []
        self._connection.clear()
        self._message.clear()
        self._outbound.clear()
        for room in rooms.values():
            await room.close()
        for client in clients:
            for handler in disconnect:
                result = handler(client, "close")
                if isawaitable(result):
                    await result

    async def apply_inbound(self, message: YjsMessage) -> None:
        room_id, client = message["roomId"], message["clientId"]
        room = self._rooms.get(room_id)
        if room is None:
            return
        await self._connect(client)
        event, data = message["event"], message["data"]
        if event == YJS_UPDATE_EVENT:
            update = _binary(data, event)
            room.doc.apply_update(update)
            await self._fanout(room_id, event, update, exclude=client)
        elif event == YJS_AWARENESS_EVENT:
            update = _binary(data, event)
            room.apply_awareness(update, client)
            await self._fanout(room_id, event, update, exclude=client)
        else:
            for handler in tuple(self._message):
                result = handler(room_id, client, event, data)
                if isawaitable(result):
                    await result

    def get_doc(self, room_id: str) -> "Doc | None":
        room = self._rooms.get(room_id)
        return room.doc if room else None

    def get_awareness(self, room_id: str) -> "Awareness | None":
        room = self._rooms.get(room_id)
        return room.awareness if room else None

    def pending(self) -> list[YjsMessage]:
        messages, self._outbound = self._outbound, []
        return messages
