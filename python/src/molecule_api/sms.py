"""Portable SMS delivery and status operations."""

from collections.abc import Sequence
from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "sms"
type DeliveryStatus = Literal["queued", "sent", "delivered", "failed"]
SMSOptions = TypedDict(
    "SMSOptions",
    {"from": str, "scheduledAt": datetime, "callbackUrl": str},
    total=False,
)


class SMSResult(TypedDict):
    id: str
    status: DeliveryStatus
    to: str


class BulkSMSMessage(TypedDict):
    to: str
    message: str
    options: NotRequired[SMSOptions]


class BulkSMSResult(TypedDict):
    results: list[SMSResult]
    total: int
    successful: int
    failed: int


class SMSStatus(TypedDict):
    id: str
    status: DeliveryStatus
    deliveredAt: NotRequired[datetime]
    error: NotRequired[str]


@runtime_checkable
class SMSProvider(Protocol):
    async def send(
        self, to: str, message: str, options: SMSOptions | None = None
    ) -> SMSResult: ...
    async def send_bulk(self, messages: Sequence[BulkSMSMessage]) -> BulkSMSResult: ...
    async def get_status(self, message_id: str) -> SMSStatus: ...


class SMS:
    """Use the SMS provider active in the application registry."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: SMSProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> SMSProvider:
        return self.bonds.require(BOND_TYPE, as_type=SMSProvider)

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def send(
        self, to: str, message: str, options: SMSOptions | None = None
    ) -> SMSResult:
        return await self.get_provider().send(to, message, options)

    async def send_bulk(self, messages: Sequence[BulkSMSMessage]) -> BulkSMSResult:
        return await self.get_provider().send_bulk(messages)

    async def get_status(self, message_id: str) -> SMSStatus:
        return await self.get_provider().get_status(message_id)
