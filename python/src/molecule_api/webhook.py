"""Swappable webhook registration and delivery contracts."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "webhook"


class WebhookOptions(TypedDict, total=False):
    secret: str
    headers: Mapping[str, str]
    retryCount: int


@dataclass(frozen=True)
class WebhookRegistration:
    id: str
    url: str = field(repr=False)
    events: tuple[str, ...]
    secret: str = field(repr=False)
    active: bool
    created_at: datetime


class DeliveryResult(TypedDict):
    webhookId: str
    deliveryId: str
    status: int
    success: bool
    duration: int


@dataclass(frozen=True)
class WebhookDelivery:
    id: str
    webhook_id: str
    event: str
    payload: object = field(repr=False)
    status: int
    success: bool
    duration: int
    created_at: datetime


class Pagination(TypedDict):
    limit: NotRequired[int]
    offset: NotRequired[int]


@runtime_checkable
class WebhookProvider(Protocol):
    async def register(
        self, url: str, events: Sequence[str], options: WebhookOptions | None = None
    ) -> WebhookRegistration: ...
    async def unregister(self, webhook_id: str) -> None: ...
    async def dispatch(self, event: str, payload: object) -> list[DeliveryResult]: ...
    async def list(self) -> list[WebhookRegistration]: ...
    async def get_delivery_log(
        self, webhook_id: str, options: Pagination | None = None
    ) -> list[WebhookDelivery]: ...
    async def retry(self, delivery_id: str) -> DeliveryResult: ...


class Webhooks:
    """Use the webhook provider active in this application."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: WebhookProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    def get_provider(self) -> WebhookProvider:
        return self.bonds.require(BOND_TYPE, as_type=WebhookProvider)

    async def register(
        self, url: str, events: Sequence[str], options: WebhookOptions | None = None
    ) -> WebhookRegistration:
        return await self.get_provider().register(url, events, options)

    async def unregister(self, webhook_id: str) -> None:
        await self.get_provider().unregister(webhook_id)

    async def dispatch(self, event: str, payload: object) -> list[DeliveryResult]:
        return await self.get_provider().dispatch(event, payload)

    async def list(self) -> list[WebhookRegistration]:
        return await self.get_provider().list()

    async def get_delivery_log(
        self, webhook_id: str, options: Pagination | None = None
    ) -> list[WebhookDelivery]:
        return await self.get_provider().get_delivery_log(webhook_id, options)

    async def retry(self, delivery_id: str) -> DeliveryResult:
        return await self.get_provider().retry(delivery_id)
