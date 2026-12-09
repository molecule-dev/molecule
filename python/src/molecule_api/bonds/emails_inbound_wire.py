"""RFC 5322 address, threading, header, and reply helpers for inbound bonds."""

from collections.abc import Iterable

from molecule_api.bond import BondRegistry
from molecule_api.emails import Attachment, EmailMessage, Emails
from molecule_api.emails_inbound import (
    InboundEmail,
    InboundEmailReply,
    InboundEmailReplyResult,
)


def unwrap_message_id(value: object) -> str | None:
    return (
        value.strip().removeprefix("<").removesuffix(">") or None
        if isinstance(value, str)
        else None
    )


def references(value: object) -> list[str]:
    return (
        [unwrap_message_id(entry) or entry for entry in value.split()]
        if isinstance(value, str)
        else []
    )


def mailbox_list(value: str) -> list[str]:
    parts = []
    start, angles, quoted = 0, 0, False
    for index, char in enumerate(value):
        if char == '"' and (index == 0 or value[index - 1] != "\\"):
            quoted = not quoted
        if quoted:
            continue
        if char == "<":
            angles += 1
        elif char == ">":
            angles = max(0, angles - 1)
        elif char == "," and not angles:
            if address := value[start:index].strip():
                parts.append(address)
            start = index + 1
    if tail := value[start:].strip():
        parts.append(tail)
    return parts


def combine_headers(pairs: Iterable[tuple[str, str]]) -> dict[str, str | list[str]]:
    result: dict[str, str | list[str]] = {}
    for name, value in pairs:
        key = name.lower()
        entry = result.get(key)
        if entry is None:
            result[key] = value
        elif isinstance(entry, list):
            entry.append(value)
        else:
            result[key] = [entry, value]
    return result


class OutboundReplies:
    def __init__(self, bonds: BondRegistry | None) -> None:
        self._bonds = bonds

    def set_default_inbound_email_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def supports_reply(self) -> bool:
        return True

    async def reply_to(
        self, email: InboundEmail, reply: InboundEmailReply
    ) -> InboundEmailReplyResult:
        sender = reply.get("from") or (email["to"][0] if email["to"] else "")
        if not sender:
            raise ValueError(
                "Provide a sender or an original recipient to reply to inbound email."
            )
        if self._bonds is None:
            raise ValueError(
                "Configure an outbound email bond before sending an inbound reply."
            )
        headers = {}
        if reply_id := email.get("messageId"):
            headers["In-Reply-To"] = f"<{reply_id}>"
            headers["References"] = " ".join(
                f"<{item}>" for item in [*email.get("references", []), reply_id]
            )
        headers.update(reply.get("headers", {}))
        outgoing = EmailMessage(
            sender=sender,
            to=email["from"],
            subject=reply.get("subject", "Re: " + email["subject"]),
            text=reply.get("textBody"),
            html=reply.get("htmlBody"),
            headers=headers,
            attachments=tuple(
                Attachment(
                    attachment["name"],
                    attachment["contentBase64"],
                    attachment["contentType"],
                    "base64",
                    attachment.get("contentId"),
                )
                for attachment in reply.get("attachments", [])
            ),
        )
        return {"id": (await Emails(self._bonds).send_mail(outgoing)).message_id or ""}
