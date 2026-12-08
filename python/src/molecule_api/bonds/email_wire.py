"""Shared address handling and MIME serialization for outgoing email bonds."""

import re
from base64 import b64decode
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email import policy
from email.headerregistry import Address as HeaderAddress
from email.message import EmailMessage as MimeMessage
from email.utils import format_datetime, make_msgid

from molecule_api.emails import Address, Attachment, EmailMessage, Recipient, Recipients


def header_text(value: str) -> str:
    if "\r" in value or "\n" in value or "\x00" in value:
        raise ValueError("Email headers must fit on one line")
    return value


_HEADER_NAME = re.compile(r"[!-9;-~]+")
_ENVELOPE_HEADERS = {
    "from",
    "sender",
    "to",
    "cc",
    "bcc",
    "reply-to",
    "subject",
    "date",
    "message-id",
    "mime-version",
    "return-path",
}


def custom_headers(values: Mapping[str, str]) -> dict[str, str]:
    checked = {}
    for name, value in values.items():
        lowered = name.lower()
        if (
            not _HEADER_NAME.fullmatch(name)
            or lowered in _ENVELOPE_HEADERS
            or lowered.startswith("content-")
        ):
            raise ValueError("Invalid custom email header name")
        checked[name] = header_text(value)
    return checked


def address_of(recipient: Recipient) -> str:
    address = recipient if isinstance(recipient, str) else recipient.address
    return header_text(address)


def mailbox(recipient: Recipient) -> str:
    address = address_of(recipient)
    if isinstance(recipient, Address) and recipient.name:
        try:
            return str(
                HeaderAddress(
                    display_name=header_text(recipient.name), addr_spec=address
                )
            )
        except (ValueError, IndexError):
            raise ValueError("The email address or display name is invalid") from None
    return address


def recipients(value: Recipients) -> tuple[Recipient, ...]:
    return (value,) if isinstance(value, (Address, str)) else tuple(value)


def attachment_bytes(attachment: Attachment) -> bytes:
    content = attachment.content
    if isinstance(content, bytes):
        return content
    if not isinstance(content, str):
        raise TypeError(
            "An email attachment stream has to be read before serialization"
        )
    encoding = attachment.encoding or "utf-8"
    if encoding == "base64":
        return b64decode(content)
    if encoding == "hex":
        return bytes.fromhex(content)
    return content.encode(encoding)


@dataclass(frozen=True)
class MimeEnvelope:
    sender: str
    recipients: tuple[str, ...]
    message_id: str
    content: bytes = field(repr=False)


def _envelope_addresses(value: str) -> tuple[str, ...]:
    parsed = policy.default.header_factory("To", value)
    return tuple(
        address.addr_spec
        for address in parsed.addresses
        if address.username and address.domain
    )


def mime_envelope(
    message: EmailMessage,
    *,
    use_crlf: bool,
    headers: Mapping[str, str | Sequence[str]] | None = None,
    allow_smtputf8: bool = False,
) -> MimeEnvelope:
    mail = MimeMessage(policy=policy.SMTP if use_crlf else policy.default)
    mail["Date"] = format_datetime(datetime.now(UTC))
    message_id = make_msgid()
    mail["Message-ID"] = message_id
    sender = mailbox(message.sender)
    mail["From"] = sender
    mail["Subject"] = header_text(message.subject)
    to = ", ".join(map(mailbox, recipients(message.to)))
    cc = ", ".join(map(mailbox, recipients(message.cc)))
    bcc = ", ".join(map(mailbox, recipients(message.bcc)))
    if to:
        mail["To"] = to
    if cc:
        mail["Cc"] = cc
    if message.reply_to is not None:
        mail["Reply-To"] = mailbox(message.reply_to)
    for name, value in custom_headers(message.headers).items():
        mail[name] = value
    for name, value in (headers or {}).items():
        if header_text(name).lower() == "bcc":
            continue
        for entry in (value,) if isinstance(value, str) else value:
            mail[name] = header_text(entry)
    if message.text is not None or message.html is None:
        mail.set_content(message.text or "")
        if message.html is not None:
            mail.add_alternative(message.html, subtype="html")
    else:
        mail.set_content(message.html, subtype="html")
    for attachment in message.attachments:
        mime_type = header_text(attachment.content_type or "application/octet-stream")
        maintype, separator, subtype = mime_type.partition("/")
        if not separator or not maintype or not subtype:
            raise ValueError("The email attachment requires a valid MIME type")
        filename = header_text(attachment.filename)
        if attachment.cid:
            cid = f"<{header_text(attachment.cid).strip('<>')}>"
            html = mail.get_body(preferencelist=("html",))
            if html is not None:
                html.add_related(
                    attachment_bytes(attachment),
                    maintype=maintype,
                    subtype=subtype,
                    filename=filename,
                    cid=cid,
                    disposition="inline",
                )
                continue
        mail.add_attachment(
            attachment_bytes(attachment),
            maintype=maintype,
            subtype=subtype,
            filename=filename,
        )
    senders = _envelope_addresses(sender)
    addresses = tuple(
        dict.fromkeys(
            (
                *_envelope_addresses(to),
                *_envelope_addresses(cc),
                *_envelope_addresses(bcc),
            )
        )
    )
    if len(senders) != 1 or not addresses:
        raise ValueError("Email delivery requires a sender and at least one recipient")
    if allow_smtputf8 and not all(
        address.isascii() for address in (*senders, *addresses)
    ):
        return MimeEnvelope(
            senders[0], addresses, message_id, mail.as_bytes(policy=policy.SMTPUTF8)
        )
    return MimeEnvelope(senders[0], addresses, message_id, mail.as_bytes())
