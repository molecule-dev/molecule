"""Portable notification inbox and delivery-preference contracts."""

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "notification-center"
type DeliveryChannel = Literal["inApp", "email", "push", "sms"]


class Notification(TypedDict):
    id: str
    userId: str
    type: str
    title: str
    body: str
    read: bool
    data: NotRequired[dict[str, object]]
    createdAt: datetime


class CreateNotification(TypedDict):
    type: str
    title: str
    body: str
    data: NotRequired[Mapping[str, object]]
    channels: NotRequired[Sequence[DeliveryChannel]]


class BulkNotification(TypedDict):
    userId: str
    notification: CreateNotification


class NotificationPreferences(TypedDict):
    email: bool
    push: bool
    sms: bool
    channels: dict[str, bool]


class PreferencePatch(TypedDict, total=False):
    email: bool
    push: bool
    sms: bool
    channels: dict[str, bool]


class NotificationQuery(TypedDict, total=False):
    limit: int
    offset: int
    read: bool
    type: str


class NotificationPage(TypedDict):
    items: list[Notification]
    total: int
    offset: int
    limit: int


@runtime_checkable
class NotificationCenterProvider(Protocol):
    async def send(
        self, user_id: str, notification: CreateNotification
    ) -> Notification: ...
    async def send_bulk(
        self, notifications: Sequence[BulkNotification]
    ) -> list[Notification]: ...
    async def get_all(
        self, user_id: str, options: NotificationQuery | None = None
    ) -> NotificationPage: ...
    async def get_unread_count(self, user_id: str) -> int: ...
    async def mark_read(self, user_id: str, notification_id: str) -> bool: ...
    async def mark_all_read(self, user_id: str) -> None: ...
    async def delete(self, user_id: str, notification_id: str) -> bool: ...
    async def get_preferences(self, user_id: str) -> NotificationPreferences: ...
    async def set_preferences(
        self, user_id: str, preferences: PreferencePatch
    ) -> None: ...


class NotificationCenter:
    """Use the notification inbox active in the application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: NotificationCenterProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> NotificationCenterProvider:
        return self.bonds.require(BOND_TYPE, as_type=NotificationCenterProvider)

    async def send(
        self, user_id: str, notification: CreateNotification
    ) -> Notification:
        return await self.get_provider().send(user_id, notification)

    async def send_bulk(
        self, notifications: Sequence[BulkNotification]
    ) -> list[Notification]:
        return await self.get_provider().send_bulk(notifications)

    async def get_all(
        self, user_id: str, options: NotificationQuery | None = None
    ) -> NotificationPage:
        return await self.get_provider().get_all(user_id, options)

    async def get_unread_count(self, user_id: str) -> int:
        return await self.get_provider().get_unread_count(user_id)

    async def mark_read(self, user_id: str, notification_id: str) -> bool:
        return await self.get_provider().mark_read(user_id, notification_id)

    async def mark_all_read(self, user_id: str) -> None:
        await self.get_provider().mark_all_read(user_id)

    async def delete(self, user_id: str, notification_id: str) -> bool:
        return await self.get_provider().delete(user_id, notification_id)

    async def get_preferences(self, user_id: str) -> NotificationPreferences:
        return await self.get_provider().get_preferences(user_id)

    async def set_preferences(self, user_id: str, preferences: PreferencePatch) -> None:
        await self.get_provider().set_preferences(user_id, preferences)
