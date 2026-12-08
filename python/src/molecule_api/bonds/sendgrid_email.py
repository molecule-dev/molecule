"""Send Molecule email through SendGrid's JSON mail API."""

import os
from base64 import b64encode
from collections.abc import Mapping
from dataclasses import dataclass, field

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
)
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition


def _address(value: Recipient) -> dict[str, str]:
    address = {"email": address_of(value)}
    if isinstance(value, Address) and value.name:
        address["name"] = header_text(value.name)
    return address


@dataclass(frozen=True)
class SendGridResponse:
    status_code: int
    headers: Mapping[str, str] = field(repr=False)
    body: bytes = field(repr=False)


class SendGridClient:
    """Post SendGrid API payloads, including vendor-specific mail options."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self._http = PrivateEndpoint(timeout)

    def api_key(self) -> str:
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
        return key

    async def send(
        self, payload: Mapping[str, object], *, read_body: bool = True
    ) -> SendGridResponse:
        key = self.api_key()
        base = (
            self._base_url
            or os.getenv("SENDGRID_BASE_URL")
            or "https://api.sendgrid.com"
        ).rstrip("/")
        try:
            reply = await self._http.post(
                base + "/v3/mail/send",
                encode_payload(dict(payload)),
                {"Authorization": f"Bearer {key}"},
                read_body=read_body,
            )
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise RuntimeError(
                f"SendGrid email request failed ({type(error).__name__})."
            ) from None
        if not reply.is_success:
            raise RuntimeError(
                f"SendGrid email request returned HTTP {reply.status_code}."
            )
        return SendGridResponse(
            reply.status_code, reply.headers, reply.content if read_body else b""
        )

    async def close(self) -> None:
        await self._http.close()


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
        self._client = SendGridClient(
            api_key=api_key, base_url=base_url, timeout=timeout
        )
        self._test_mode = test_mode

    def get_client(self) -> SendGridClient:
        return self._client

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        self._client.api_key()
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
            for item in message.attachments:
                if not isinstance(item.content, (bytes, str)):
                    raise TypeError(
                        "Stream attachments are not supported by the SendGrid provider"
                    )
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
        reply = await self._client.send(payload, read_body=False)
        return EmailSendResult(
            tuple(map(address_of, to)),
            message_id=reply.headers.get("x-message-id"),
            response=str(reply.status_code),
        )

    async def close(self) -> None:
        await self._client.close()
