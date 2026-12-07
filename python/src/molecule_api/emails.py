"""Email message, transport and delivery result contracts."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from molecule_api.bond import BondRegistry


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
    content: str | bytes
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
        return self.bonds.require("email", as_type=EmailTransport)

    def has_transport(self) -> bool:
        """Check whether an email transport is bonded."""
        return self.bonds.is_bonded("email")

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        """Send the message using the active transport."""
        return await self.get_transport().send_mail(message)
