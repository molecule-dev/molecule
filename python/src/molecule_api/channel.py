"""Portable outbound channel contracts and inbound webhook normalization."""

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "channel"


class ChannelAttachment(TypedDict, total=False):
    filename: str
    contentType: str
    url: str
    data: bytes
    caption: str


class ChannelButton(TypedDict):
    label: str
    value: str


class OutboundMessage(TypedDict):
    kind: Literal["text", "rich", "media"]
    text: NotRequired[str]
    attachments: NotRequired[Sequence[ChannelAttachment]]
    buttons: NotRequired[Sequence[ChannelButton]]
    thread_id: NotRequired[str]


class SendResult(TypedDict):
    messageId: str
    deliveredAt: datetime


InboundMessage = TypedDict(
    "InboundMessage",
    {
        "from": str,
        "channel": str,
        "receivedAt": datetime,
        "text": NotRequired[str],
        "attachments": NotRequired[Sequence[ChannelAttachment]],
        "payload": NotRequired[object],
        "thread_id": NotRequired[str],
    },
)


class ChannelFeatures(TypedDict):
    text: bool
    buttons: bool
    attachments: bool
    threads: bool
    signedWebhooks: bool


@runtime_checkable
class ChannelProvider(Protocol):
    @property
    def name(self) -> str: ...
    async def send_message(self, to: str, message: OutboundMessage) -> SendResult: ...
    def verify_webhook_signature(
        self, headers: Mapping[str, str], body: str | bytes
    ) -> bool: ...
    def parse_inbound(self, payload: object) -> InboundMessage: ...
    def list_supported_features(self) -> ChannelFeatures: ...


class Channels:
    """Resolve named message transports and an optional default channel."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(
        self, provider: ChannelProvider, *, name: str | None = None
    ) -> None:
        if name is None:
            self.bonds.bond(BOND_TYPE, provider)
            return
        self.bonds.bond(BOND_TYPE, name, provider)
        if not self.bonds.is_bonded(BOND_TYPE):
            self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> ChannelProvider | None:
        if self.bonds.is_bonded(BOND_TYPE):
            return self.bonds.require(BOND_TYPE, as_type=ChannelProvider)
        name = next(iter(self.bonds.get_all(BOND_TYPE)), None)
        return self.get_provider_by_name(name) if name is not None else None

    def get_provider_by_name(self, name: str) -> ChannelProvider | None:
        if self.bonds.is_bonded(BOND_TYPE, name):
            return self.bonds.require(BOND_TYPE, name, as_type=ChannelProvider)
        return None

    def get_all_providers(self) -> dict[str, ChannelProvider]:
        return {
            name: self.bonds.require(BOND_TYPE, name, as_type=ChannelProvider)
            for name in self.bonds.get_all(BOND_TYPE)
        }

    def has_provider(self, name: str | None = None) -> bool:
        return (
            self.get_provider() if name is None else self.get_provider_by_name(name)
        ) is not None

    def require_provider(self) -> ChannelProvider:
        if (provider := self.get_provider()) is None:
            raise LookupError("No default channel provider is configured.")
        return provider

    def require_provider_by_name(self, name: str) -> ChannelProvider:
        if (provider := self.get_provider_by_name(name)) is None:
            raise LookupError(f"Channel provider {name!r} is not configured.")
        return provider
