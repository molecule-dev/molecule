"""Application-scoped realtime providers, room contracts, and join guards."""

import logging
from collections.abc import Awaitable, Callable, Mapping
from datetime import datetime
from typing import TYPE_CHECKING, NotRequired, Protocol, TypedDict, runtime_checkable
from weakref import WeakKeyDictionary

from molecule_api.bond import BondRegistry

if TYPE_CHECKING:
    from fastapi import FastAPI

logger = logging.getLogger(__name__)
BOND_TYPE = "realtime"


class Room(TypedDict):
    id: str
    name: str
    clients: list[str]
    metadata: NotRequired[Mapping[str, object]]


class RoomOptions(TypedDict, total=False):
    maxClients: int
    metadata: Mapping[str, object]
    persistent: bool


class Presence(TypedDict):
    clientId: str
    joinedAt: datetime
    metadata: NotRequired[Mapping[str, object]]


class JoinRequest(TypedDict):
    clientId: str
    room: str
    auth: Mapping[str, object]
    headers: NotRequired[Mapping[str, str | list[str]]]


type MessageHandler = Callable[[str, str, str, object], None | Awaitable[None]]
type ConnectionHandler = Callable[[str, Mapping[str, object]], None | Awaitable[None]]
type DisconnectionHandler = Callable[[str, str], None | Awaitable[None]]
type JoinGuard = Callable[[JoinRequest], bool | Awaitable[bool]]


@runtime_checkable
class RealtimeProvider(Protocol):
    async def create_room(
        self, name: str, options: RoomOptions | None = None
    ) -> Room: ...
    async def join_room(self, room_id: str, client_id: str) -> None: ...
    async def leave_room(self, room_id: str, client_id: str) -> None: ...
    async def broadcast(self, room_id: str, event: str, data: object) -> None: ...
    async def send_to(self, client_id: str, event: str, data: object) -> None: ...
    def on_message(self, handler: MessageHandler) -> None: ...
    def on_connection(self, handler: ConnectionHandler) -> None: ...
    def on_disconnection(self, handler: DisconnectionHandler) -> None: ...
    async def get_presence(self, room_id: str) -> list[Presence]: ...
    async def get_rooms(self) -> list[Room]: ...
    async def close(self) -> None: ...


@runtime_checkable
class ASGIRealtimeProvider(Protocol):
    def mount(self, app: "FastAPI") -> None: ...


type RegisterHandler = Callable[[RealtimeProvider], None]
_registrations: WeakKeyDictionary[BondRegistry, list[RegisterHandler]] = (
    WeakKeyDictionary()
)


class Realtime:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: RealtimeProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)
        self._apply_pending(provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> RealtimeProvider:
        provider = self.bonds.get(BOND_TYPE)
        if provider is None:
            raise LookupError(
                "Realtime provider is unavailable. Bond a realtime provider first."
            )
        if not isinstance(provider, RealtimeProvider):
            raise TypeError("The realtime bond must implement RealtimeProvider")
        self._apply_pending(provider)
        return provider

    def _apply_pending(self, provider: RealtimeProvider) -> None:
        for registration in _registrations.pop(self.bonds, []):
            registration(provider)

    def _register(self, registration: RegisterHandler) -> None:
        if self.has_provider():
            registration(self.get_provider())
        else:
            _registrations.setdefault(self.bonds, []).append(registration)

    def on_message(self, handler: MessageHandler) -> None:
        self._register(lambda provider: provider.on_message(handler))

    def on_connection(self, handler: ConnectionHandler) -> None:
        self._register(lambda provider: provider.on_connection(handler))

    def on_disconnection(self, handler: DisconnectionHandler) -> None:
        self._register(lambda provider: provider.on_disconnection(handler))

    def on_join_request(self, guard: JoinGuard) -> None:
        def register(provider: RealtimeProvider) -> None:
            method = getattr(provider, "on_join_request", None)
            if callable(method):
                method(guard)
            else:
                logger.warning(
                    "Realtime provider cannot enforce a registered join guard"
                )

        self._register(register)

    async def create_room(self, name: str, options: RoomOptions | None = None) -> Room:
        return await self.get_provider().create_room(name, options)

    async def join_room(self, room_id: str, client_id: str) -> None:
        await self.get_provider().join_room(room_id, client_id)

    async def leave_room(self, room_id: str, client_id: str) -> None:
        await self.get_provider().leave_room(room_id, client_id)

    async def broadcast(self, room_id: str, event: str, data: object) -> None:
        await self.get_provider().broadcast(room_id, event, data)

    async def send_to(self, client_id: str, event: str, data: object) -> None:
        await self.get_provider().send_to(client_id, event, data)

    async def get_presence(self, room_id: str) -> list[Presence]:
        return await self.get_provider().get_presence(room_id)

    async def get_rooms(self) -> list[Room]:
        return await self.get_provider().get_rooms()

    async def close(self) -> None:
        await self.get_provider().close()
