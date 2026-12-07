"""Send Molecule email messages through Resend's HTTP API."""

import base64
import os
import re

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.emails import (
    Address,
    Attachment,
    EmailMessage,
    EmailSendResult,
    Recipient,
    Recipients,
    materialize_attachments,
)


def _address(recipient: Recipient) -> str:
    return recipient if isinstance(recipient, str) else recipient.address


def _formatted(recipient: Recipient) -> str:
    address = _address(recipient)
    name = (
        re.sub(r"[\r\n]+", " ", recipient.name).strip()
        if isinstance(recipient, Address) and recipient.name
        else ""
    )
    if not name:
        return address
    if not re.fullmatch(r"[\w .'-]+", name):
        name = '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return f"{name} <{address}>"


def _recipients(items: Recipients) -> list[Recipient]:
    return [items] if isinstance(items, (str, Address)) else list(items)


def _attachment(item: Attachment) -> dict:
    source = item.content
    if isinstance(source, bytes):
        content = source
    elif not isinstance(source, str):
        raise TypeError(
            "An email attachment stream has to be read before serialization"
        )
    elif item.encoding == "base64":
        content = base64.b64decode(source)
    elif item.encoding == "hex":
        content = bytes.fromhex(source)
    else:
        try:
            content = source.encode(item.encoding or "utf-8")
        except LookupError:
            content = source.encode()
    result = {"filename": item.filename, "content": base64.b64encode(content).decode()}
    if item.content_type:
        result["content_type"] = item.content_type
    if item.cid:
        result["content_id"] = item.cid
    return result


class ResendEmail:
    """Resolve Resend settings at send time, including late-bound secrets."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        sender: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self._sender = sender
        self._timeout = timeout

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        """Send recipients, optional headers and attachments, then return the delivery receipt."""
        key = (
            self._api_key if self._api_key is not None else os.getenv("RESEND_API_KEY")
        )
        if not key:
            raise VendorError(
                "MISSING_API_KEY", "Email delivery requires RESEND_API_KEY."
            )
        sender = (
            _formatted(message.sender)
            if _address(message.sender).strip()
            else (self._sender or os.getenv("RESEND_FROM", "").strip())
        )
        if not sender:
            raise VendorError("MISSING_SENDER", "Email delivery requires RESEND_FROM.")
        to = _recipients(message.to)
        cc = list(map(_formatted, _recipients(message.cc)))
        bcc = list(map(_formatted, _recipients(message.bcc)))
        recipients = list(map(_formatted, to))
        reply = _formatted(message.reply_to) if message.reply_to is not None else None
        for value in (sender, *recipients, *cc, *bcc, reply, message.subject):
            if value and ("\r" in value or "\n" in value):
                raise ValueError("Email addresses and subjects must fit on one line")
        payload: dict[str, object] = {
            "from": sender,
            "to": recipients,
            "subject": message.subject,
        }
        for field, value in (
            ("text", message.text),
            ("html", message.html),
            ("cc", cc),
            ("bcc", bcc),
            ("reply_to", reply),
        ):
            if value:
                payload[field] = value
        if message.attachments:
            prepared = await materialize_attachments(message)
            payload["attachments"] = list(map(_attachment, prepared.attachments))
        client = JsonHttpClient(
            self._base_url or os.getenv("RESEND_BASE_URL") or "https://api.resend.com",
            timeout=self._timeout,
        )
        status, response = await client.post(
            "emails", payload, {"Authorization": f"Bearer {key}"}
        )
        identifier = response.get("id") if isinstance(response, dict) else None
        return EmailSendResult(
            tuple(map(_address, to)),
            message_id=identifier if isinstance(identifier, str) else None,
            response=str(status),
        )
