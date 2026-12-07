"""Send Molecule email through SendGrid's JSON mail API."""

import os
from base64 import b64encode

import httpx

from molecule_api.bonds.email_wire import (
    address_of,
    attachment_bytes,
    custom_headers,
    header_text,
    recipients,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.emails import (
    Address,
    EmailMessage,
    EmailSendResult,
    Recipient,
    materialize_attachments,
)
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition


def _address(value: Recipient) -> dict[str, str]:
    address = {"email": address_of(value)}
    if isinstance(value, Address) and value.name:
        address["name"] = header_text(value.name)
    return address


class SendGridEmail:
    secret_definitions = (
        SecretDefinition(
            "SENDGRID_API_KEY",
            "SendGrid Mail Send API key.",
            help_url="https://app.sendgrid.com/settings/api_keys",
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        test_mode: bool | None = None,
        timeout: float = 10,
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self._test_mode = test_mode
        self._http = PrivateEndpoint(timeout)

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        key = (
            self._api_key
            if self._api_key is not None
            else os.getenv("SENDGRID_API_KEY")
        )
        if not key:
            raise ApiError(
                503,
                "config.notConfigured",
                "Set SENDGRID_API_KEY to send email with SendGrid.",
            )
        content = [
            {"type": kind, "value": value}
            for kind, value in (
                ("text/plain", message.text),
                ("text/html", message.html),
            )
            if value
        ]
        if not content:
            raise ValueError("SendGrid messages require text or HTML content")
        to = recipients(message.to)
        envelope = {"to": list(map(_address, to))}
        for role, entries in (("cc", message.cc), ("bcc", message.bcc)):
            if entries:
                envelope[role] = list(map(_address, recipients(entries)))
        payload: dict[str, object] = {
            "from": _address(message.sender),
            "subject": header_text(message.subject),
            "personalizations": [envelope],
            "content": content,
        }
        if message.reply_to is not None:
            payload["reply_to"] = _address(message.reply_to)
        if message.headers:
            payload["headers"] = custom_headers(message.headers)
        if message.attachments:
            attachments = []
            prepared = await materialize_attachments(message)
            for item in prepared.attachments:
                attachment = {
                    "filename": header_text(item.filename),
                    "content": b64encode(attachment_bytes(item)).decode(),
                    "disposition": "inline" if item.cid else "attachment",
                }
                if item.cid:
                    attachment["content_id"] = header_text(item.cid)
                if item.content_type:
                    attachment["type"] = header_text(item.content_type)
                attachments.append(attachment)
            payload["attachments"] = attachments
        if (
            os.getenv("SENDGRID_TEST_MODE") == "true"
            if self._test_mode is None
            else self._test_mode
        ):
            payload["mail_settings"] = {"sandbox_mode": {"enable": True}}
        base = (
            self._base_url
            or os.getenv("SENDGRID_BASE_URL")
            or "https://api.sendgrid.com"
        ).rstrip("/")
        try:
            reply = await self._http.post(
                base + "/v3/mail/send",
                encode_payload(payload),
                {"Authorization": f"Bearer {key}"},
                read_body=False,
            )
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise RuntimeError(
                f"SendGrid email request failed ({type(error).__name__})."
            ) from None
        if not reply.is_success:
            raise RuntimeError(
                f"SendGrid email request returned HTTP {reply.status_code}."
            )
        return EmailSendResult(
            tuple(map(address_of, to)),
            message_id=reply.headers.get("x-message-id"),
            response=str(reply.status_code),
        )

    async def close(self) -> None:
        await self._http.close()
