"""Email message, transport and delivery result contracts."""

import asyncio
from collections.abc import AsyncIterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import BinaryIO, Protocol, runtime_checkable

from molecule_api.bond import BondRegistry
from molecule_api.i18n import I18n


@dataclass(frozen=True)
class Address:
    """An email address with an optional display name."""

    address: str
    name: str | None = None


Recipient = str | Address
Recipients = Recipient | Sequence[Recipient]


@dataclass(frozen=True)
class Attachment:
    """A named email attachment or inline content item."""

    filename: str
    content: str | bytes | BinaryIO | AsyncIterable[bytes]
    content_type: str | None = None
    encoding: str | None = None
    cid: str | None = None


@dataclass(frozen=True, repr=False)
class EmailMessage:
    """An outbound message whose body may carry a private account link."""

    sender: Recipient
    to: Recipients
    subject: str
    text: str | None = None
    html: str | None = None
    cc: Recipients = ()
    bcc: Recipients = ()
    reply_to: Recipient | None = None
    attachments: tuple[Attachment, ...] = ()
    subject_key: str | None = None
    text_key: str | None = None
    html_key: str | None = None
    headers: Mapping[str, str] = field(default_factory=dict)


async def materialize_attachments(message: EmailMessage) -> EmailMessage:
    """Read stream attachments for a transport that serializes a complete message."""
    if all(isinstance(item.content, (str, bytes)) for item in message.attachments):
        return message
    attachments = []
    for item in message.attachments:
        content = item.content
        if isinstance(content, (str, bytes)):
            attachments.append(item)
            continue
        if isinstance(content, AsyncIterable):
            buffer = bytearray()
            async for chunk in content:
                if not isinstance(chunk, bytes):
                    raise TypeError("An email attachment stream must yield bytes")
                buffer.extend(chunk)
            body = bytes(buffer)
        else:
            body = await asyncio.to_thread(content.read)
            if not isinstance(body, bytes):
                raise TypeError("An email attachment stream must return bytes")
        attachments.append(replace(item, content=body))
    return replace(message, attachments=tuple(attachments))


@dataclass(frozen=True)
class EmailSendResult:
    """The provider's delivery acceptance response."""

    accepted: tuple[str, ...]
    rejected: tuple[str, ...] = ()
    message_id: str | None = None
    response: str | None = None


@runtime_checkable
class EmailTransport(Protocol):
    """Deliver a message through a swappable transport."""

    async def send_mail(self, message: EmailMessage) -> EmailSendResult: ...


class Emails:
    """Send email using the application's currently bonded transport."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_transport(self, transport: EmailTransport) -> None:
        """Bond an email transport."""
        self.bonds.bond("email", transport)

    def get_transport(self) -> EmailTransport:
        """Return the active transport."""
        try:
            return self.bonds.require("email", as_type=EmailTransport)
        except LookupError as error:
            message = I18n(self.bonds).translate(
                "emails.error.noProvider",
                default="Email transport not configured. Call setTransport() first.",
            )
            raise LookupError(message) from error

    def has_transport(self) -> bool:
        """Check whether an email transport is bonded."""
        return self.bonds.is_bonded("email")

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        """Send the message using the active transport."""
        return await self.get_transport().send_mail(message)
