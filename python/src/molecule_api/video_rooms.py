"""Provider-neutral video rooms, join tokens, and recordings."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "video-rooms"
type RoomPrivacy = Literal["public", "private"]
type RecordingStatus = Literal["processing", "ready", "failed", "deleted"]


class CreateRoomOptions(TypedDict, total=False):
    name: str
    expiresAt: datetime
    maxParticipants: int
    recording: bool
    privacy: RoomPrivacy


class Room(TypedDict):
    name: str
    url: str
    expiresAt: NotRequired[datetime]
    maxParticipants: NotRequired[int]
    recording: NotRequired[bool]
    privacy: NotRequired[RoomPrivacy]


class RoomCreated(Room):
    token: NotRequired[str]


class CreateMeetingTokenOptions(TypedDict, total=False):
    isOwner: bool
    userName: str
    expiresAt: datetime


class Recording(TypedDict):
    id: str
    roomName: str
    startedAt: NotRequired[datetime]
    duration: NotRequired[float]
    status: NotRequired[RecordingStatus]
    downloadUrl: NotRequired[str]


@runtime_checkable
class VideoRoomsProvider(Protocol):
    async def create_room(self, options: CreateRoomOptions) -> RoomCreated: ...
    async def delete_room(self, name: str) -> None: ...
    async def get_room(self, name: str) -> Room | None: ...
    async def create_meeting_token(
        self, room_name: str, options: CreateMeetingTokenOptions | None = None
    ) -> str: ...
    async def list_recordings(self, room_name: str) -> list[Recording]: ...


class VideoRooms:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: VideoRoomsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> VideoRoomsProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, VideoRoomsProvider):
            raise TypeError("The video-rooms bond must implement VideoRoomsProvider")
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def create_room(self, options: CreateRoomOptions) -> RoomCreated:
        return await self.get_provider().create_room(options)

    async def delete_room(self, name: str) -> None:
        await self.get_provider().delete_room(name)

    async def get_room(self, name: str) -> Room | None:
        return await self.get_provider().get_room(name)

    async def create_meeting_token(
        self, room_name: str, options: CreateMeetingTokenOptions | None = None
    ) -> str:
        return await self.get_provider().create_meeting_token(room_name, options)

    async def list_recordings(self, room_name: str) -> list[Recording]:
        return await self.get_provider().list_recordings(room_name)
