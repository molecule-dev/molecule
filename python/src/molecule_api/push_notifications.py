"""Portable Web Push payloads, delivery results and provider selection."""

import asyncio
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "push-notifications"


class SubscriptionKeys(TypedDict):
    p256dh: str
    auth: str


class PushSubscription(TypedDict):
    endpoint: str
    keys: SubscriptionKeys


class NotificationAction(TypedDict):
    action: str
    title: str
    icon: NotRequired[str]


class NotificationOptions(TypedDict, total=False):
    body: str
    icon: str
    badge: str
    image: str
    tag: str
    data: Mapping[str, object]
    actions: Sequence[NotificationAction]
    requireInteraction: bool
    silent: bool


class NotificationPayload(TypedDict):
    title: str
    options: NotRequired[NotificationOptions]


class SendOptions(TypedDict, total=False):
    ttl: int
    urgency: Literal["very-low", "low", "normal", "high"]
    topic: str


class SendResult(TypedDict):
    statusCode: int
    headers: Mapping[str, str]
    body: str


class SendManyResult(TypedDict):
    subscription: PushSubscription
    result: NotRequired[SendResult]
    error: NotRequired[Exception]


@dataclass(frozen=True)
class VapidKeys:
    public_key: str
    private_key: str = field(repr=False)


@dataclass(frozen=True)
class VapidConfig(VapidKeys):
    email: str


class PushDeliveryError(RuntimeError):
    def __init__(self, result: SendResult) -> None:
        self.status_code = result["statusCode"]
        self.headers = result["headers"]
        self.body = result["body"]
        super().__init__(f"Push service returned HTTP {self.status_code}.")


@runtime_checkable
class PushNotificationProvider(Protocol):
    def configure(self, config: VapidConfig | None = None) -> None: ...
    async def send(
        self,
        subscription: PushSubscription,
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> SendResult: ...
    async def send_many(
        self,
        subscriptions: Sequence[PushSubscription],
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> list[SendManyResult]: ...
    def generate_vapid_keys(self) -> VapidKeys: ...
    def get_public_key(self) -> str | None: ...


async def send_batch(
    send: Callable[
        [PushSubscription, NotificationPayload, SendOptions | None],
        Awaitable[SendResult],
    ],
    subscriptions: Sequence[PushSubscription],
    payload: NotificationPayload,
    options: SendOptions | None = None,
    *,
    sequential: bool = False,
) -> list[SendManyResult]:
    async def attempt(subscription: PushSubscription) -> SendManyResult:
        try:
            return {
                "subscription": subscription,
                "result": await send(subscription, payload, options),
            }
        except Exception as error:  # noqa: BLE001 - each recipient has its own delivery outcome
            return {"subscription": subscription, "error": error}

    if sequential:
        return [await attempt(subscription) for subscription in subscriptions]
    return await asyncio.gather(
        *(attempt(subscription) for subscription in subscriptions)
    )


class PushNotifications:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: PushNotificationProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> PushNotificationProvider | None:
        provider = self.bonds.get(BOND_TYPE)
        if provider is not None and not isinstance(provider, PushNotificationProvider):
            raise TypeError(
                "The push-notifications bond must implement PushNotificationProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def require_provider(self) -> PushNotificationProvider:
        if (provider := self.get_provider()) is None:
            raise LookupError("No push notification provider bonded")
        return provider

    def configure(self, config: VapidConfig | None = None) -> None:
        self.require_provider().configure(config)

    async def send(
        self,
        subscription: PushSubscription,
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> SendResult:
        return await self.require_provider().send(subscription, payload, options)

    async def send_many(
        self,
        subscriptions: Sequence[PushSubscription],
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> list[SendManyResult]:
        return await self.require_provider().send_many(subscriptions, payload, options)

    def generate_vapid_keys(self) -> VapidKeys:
        return self.require_provider().generate_vapid_keys()

    def get_public_key(self) -> str | None:
        return self.require_provider().get_public_key()

    async def fetch_public_key(self) -> str | None:
        provider = self.require_provider()
        if callable(fetch := getattr(provider, "fetch_public_key", None)):
            return await fetch()
        return provider.get_public_key()
