"""Concurrent delivery through registered outbound notification channels."""

import asyncio
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "notifications"


class Notification(TypedDict):
    subject: str
    body: str
    metadata: NotRequired[Mapping[str, object]]


class NotificationResult(TypedDict):
    success: bool
    error: NotRequired[str]
    channel: NotRequired[str]
    sentAt: NotRequired[str]


@runtime_checkable
class NotificationsProvider(Protocol):
    @property
    def name(self) -> str: ...
    async def send(self, notification: Notification) -> NotificationResult: ...


class Notifications:
    """Use named transports while keeping one channel's failure isolated."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, name: str, provider: NotificationsProvider) -> None:
        self.bonds.bond(BOND_TYPE, name, provider)

    def get_provider(self, name: str) -> NotificationsProvider | None:
        if self.bonds.is_bonded(BOND_TYPE, name):
            return self.bonds.require(BOND_TYPE, name, as_type=NotificationsProvider)
        return None

    def has_provider(self) -> bool:
        return bool(self.bonds.get_all(BOND_TYPE))

    def get_all_providers(self) -> dict[str, NotificationsProvider]:
        return {
            name: self.bonds.require(BOND_TYPE, name, as_type=NotificationsProvider)
            for name in self.bonds.get_all(BOND_TYPE)
        }

    async def notify_all(self, notification: Notification) -> list[NotificationResult]:
        providers = self.get_all_providers()
        sent_at = (
            datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        )
        results = await asyncio.gather(
            *(provider.send(notification) for provider in providers.values()),
            return_exceptions=True,
        )
        return [
            {
                **(
                    {"success": False, "error": type(result).__name__}
                    if isinstance(result, BaseException)
                    else result
                ),
                "channel": name,
                "sentAt": sent_at,
            }
            for name, result in zip(providers, results, strict=True)
        ]
