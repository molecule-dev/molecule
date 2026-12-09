"""Provider-neutral scheduled video meetings and meeting discovery."""

from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "video-meetings"
type MeetingType = Literal["instant", "scheduled", "recurring"]


class MeetingSettings(TypedDict, total=False):
    hostVideo: bool
    participantVideo: bool
    joinBeforeHost: bool
    muteUponEntry: bool
    waitingRoom: bool
    autoRecording: Literal["none", "local", "cloud"]
    extra: dict[str, object]


class UpdateMeetingOptions(TypedDict, total=False):
    topic: str
    startTime: datetime
    durationMinutes: int
    agenda: str
    password: str
    settings: MeetingSettings
    timezone: str


class CreateMeetingOptions(TypedDict):
    topic: str
    startTime: NotRequired[datetime]
    durationMinutes: NotRequired[int]
    agenda: NotRequired[str]
    password: NotRequired[str]
    settings: NotRequired[MeetingSettings]
    timezone: NotRequired[str]
    type: NotRequired[MeetingType]


class ListMeetingsOptions(TypedDict, total=False):
    type: MeetingType | Literal["live", "upcoming"]
    pageSize: int
    pageToken: str


class Meeting(TypedDict):
    id: str
    topic: str
    joinUrl: str
    startUrl: NotRequired[str]
    meetingCode: NotRequired[str]
    password: NotRequired[str]
    startTime: NotRequired[datetime]
    durationMinutes: NotRequired[int]
    agenda: NotRequired[str]
    type: NotRequired[MeetingType]
    timezone: NotRequired[str]
    settings: NotRequired[MeetingSettings]


class MeetingPage(TypedDict):
    meetings: list[Meeting]
    nextPageToken: NotRequired[str]


@runtime_checkable
class VideoMeetingsProvider(Protocol):
    async def create_meeting(
        self, options: CreateMeetingOptions, user_id: str = "me"
    ) -> Meeting: ...
    async def get_meeting(self, meeting_id: str) -> Meeting | None: ...
    async def update_meeting(
        self, meeting_id: str, patch: UpdateMeetingOptions
    ) -> Meeting: ...
    async def delete_meeting(self, meeting_id: str) -> None: ...
    async def list_meetings(
        self, user_id: str, options: ListMeetingsOptions | None = None
    ) -> MeetingPage: ...


class VideoMeetings:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: VideoMeetingsProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> VideoMeetingsProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, VideoMeetingsProvider):
            raise TypeError(
                "The video-meetings bond must implement VideoMeetingsProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def create_meeting(
        self, options: CreateMeetingOptions, user_id: str = "me"
    ) -> Meeting:
        return await self.get_provider().create_meeting(options, user_id)

    async def get_meeting(self, meeting_id: str) -> Meeting | None:
        return await self.get_provider().get_meeting(meeting_id)

    async def update_meeting(
        self, meeting_id: str, patch: UpdateMeetingOptions
    ) -> Meeting:
        return await self.get_provider().update_meeting(meeting_id, patch)

    async def delete_meeting(self, meeting_id: str) -> None:
        await self.get_provider().delete_meeting(meeting_id)

    async def list_meetings(
        self, user_id: str, options: ListMeetingsOptions | None = None
    ) -> MeetingPage:
        return await self.get_provider().list_meetings(user_id, options)
