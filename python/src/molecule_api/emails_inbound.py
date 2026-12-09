"""Application-scoped inbound email parsing, verification, and replies."""

from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import NotRequired, Protocol, TypedDict, runtime_checkable

from molecule_api.bond import BondRegistry

BOND_TYPE = "emails-inbound"
type InboundHeaders = Mapping[str, str | Sequence[str] | None]
type InboundBody = bytes | str | Mapping[str, object]


class InboundEmailAttachment(TypedDict):
    name: str
    contentType: str
    contentBase64: str
    sizeBytes: NotRequired[float]
    contentId: NotRequired[str]


InboundEmail = TypedDict(
    "InboundEmail",
    {
        "id": str,
        "from": str,
        "to": list[str],
        "cc": NotRequired[list[str]],
        "subject": str,
        "textBody": NotRequired[str],
        "htmlBody": NotRequired[str],
        "attachments": NotRequired[list[InboundEmailAttachment]],
        "headers": dict[str, str | list[str]],
        "receivedAt": datetime,
        "messageId": NotRequired[str],
        "inReplyTo": NotRequired[str],
        "references": NotRequired[list[str]],
    },
)


InboundEmailReply = TypedDict(
    "InboundEmailReply",
    {
        "subject": NotRequired[str],
        "textBody": NotRequired[str],
        "htmlBody": NotRequired[str],
        "attachments": NotRequired[list[InboundEmailAttachment]],
        "from": NotRequired[str],
        "headers": NotRequired[dict[str, str]],
    },
)


class InboundEmailReplyResult(TypedDict):
    id: str


@runtime_checkable
class InboundEmailProvider(Protocol):
    async def parse_webhook_payload(
        self, headers: InboundHeaders, body: InboundBody
    ) -> InboundEmail: ...
    async def verify_signature(
        self, headers: InboundHeaders, body: bytes | str
    ) -> bool: ...
    def supports_reply(self) -> bool: ...


@runtime_checkable
class InboundEmailReplyProvider(InboundEmailProvider, Protocol):
    async def reply_to(
        self, email: InboundEmail, reply: InboundEmailReply
    ) -> InboundEmailReplyResult: ...


@runtime_checkable
class InboundEmailBondsAware(Protocol):
    def set_default_inbound_email_bonds(self, bonds: BondRegistry) -> None: ...


class InboundEmails:
    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: InboundEmailProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider)

    def get_provider(self) -> InboundEmailProvider:
        provider: object = self.bonds.require(BOND_TYPE)
        if not isinstance(provider, InboundEmailProvider):
            raise TypeError(
                "The email-inbound bond must implement InboundEmailProvider"
            )
        return provider

    def has_provider(self) -> bool:
        return self.bonds.is_bonded(BOND_TYPE)

    async def parse_webhook_payload(
        self, headers: InboundHeaders, body: InboundBody
    ) -> InboundEmail:
        return await self.get_provider().parse_webhook_payload(headers, body)

    async def verify_signature(
        self, headers: InboundHeaders, body: bytes | str
    ) -> bool:
        return await self.get_provider().verify_signature(headers, body)

    def supports_reply(self) -> bool:
        provider = self.get_provider()
        return (
            isinstance(provider, InboundEmailReplyProvider)
            and provider.supports_reply()
        )

    async def reply_to(
        self, email: InboundEmail, reply: InboundEmailReply
    ) -> InboundEmailReplyResult:
        provider = self.get_provider()
        if (
            not isinstance(provider, InboundEmailReplyProvider)
            or not provider.supports_reply()
        ):
            raise ValueError("The inbound email provider does not support replies.")
        return await provider.reply_to(email, reply)
