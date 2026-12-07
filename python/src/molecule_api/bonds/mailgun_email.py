"""Send Molecule email through Mailgun's multipart message API."""

import os
import re
from base64 import b64encode
from math import isfinite
from uuid import uuid4

import httpx

from molecule_api.bonds.email_wire import (
    address_of,
    attachment_bytes,
    custom_headers,
    header_text,
    mailbox,
    recipients,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.emails import EmailMessage, EmailSendResult, materialize_attachments
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition

_DOMAIN = re.compile(r"[A-Za-z0-9.-]+")
_SANDBOX = re.compile(r"sandbox.*\.mailgun\.org", re.IGNORECASE)


class MailgunEmail:
    secret_definitions = (
        SecretDefinition(
            "MAILGUN_API_KEY",
            "Mailgun API key.",
            help_url="https://app.mailgun.com/settings/api_security",
        ),
        SecretDefinition(
            "MAILGUN_DOMAIN",
            "Mailgun sending domain.",
            help_url="https://app.mailgun.com/mg/sending/domains",
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        domain: str | None = None,
        api_host: str | None = None,
        test_mode: bool | None = None,
        timeout: float | None = None,
    ) -> None:
        self._api_key = api_key
        self._domain = domain
        self._host = api_host
        self._test_mode = test_mode
        if timeout is None:
            try:
                timeout = float(os.getenv("MAILGUN_TIMEOUT_MS", "10000")) / 1000
            except ValueError:
                timeout = 10
        self._http = PrivateEndpoint(
            timeout if isfinite(timeout) and timeout > 0 else 10
        )

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        key = (
            self._api_key if self._api_key is not None else os.getenv("MAILGUN_API_KEY")
        )
        domain = (
            self._domain if self._domain is not None else os.getenv("MAILGUN_DOMAIN")
        )
        if not key:
            raise ApiError(
                503,
                "config.notConfigured",
                "Set MAILGUN_API_KEY to send email with Mailgun.",
            )
        if not domain:
            raise ApiError(
                503,
                "config.notConfigured",
                "Set MAILGUN_DOMAIN to send email with Mailgun.",
            )
        if not _DOMAIN.fullmatch(domain):
            raise ValueError("MAILGUN_DOMAIN must be a domain name")
        sandbox = (
            self._test_mode
            if self._test_mode is not None
            else os.getenv("MAILGUN_TEST_MODE") == "true"
            or _SANDBOX.fullmatch(domain) is not None
        )
        fields = {
            "from": mailbox(message.sender),
            "subject": header_text(message.subject),
        }
        fields.update(
            (f"h:{name}", value)
            for name, value in custom_headers(message.headers).items()
        )
        if message.reply_to is not None:
            fields["h:Reply-To"] = mailbox(message.reply_to)
        if message.text is not None:
            fields["text"] = message.text
        if message.html is not None:
            fields["html"] = message.html
        if sandbox:
            fields["o:testmode"] = "yes"
        parts: list[tuple[str, tuple]] = [
            (name, (None, value)) for name, value in fields.items()
        ]
        envelope = []
        for category, destination in (
            ("to", message.to),
            ("cc", message.cc),
            ("bcc", message.bcc),
        ):
            for item in recipients(destination):
                parts.append((category, (None, mailbox(item))))
                envelope.append(address_of(item))
        prepared = await materialize_attachments(message)
        for attachment in prepared.attachments:
            kind = "inline" if attachment.cid else "attachment"
            parts.append(
                (
                    kind,
                    (
                        header_text(attachment.filename),
                        attachment_bytes(attachment),
                        header_text(
                            attachment.content_type or "application/octet-stream"
                        ),
                    ),
                )
            )
        host = self._host or os.getenv("MAILGUN_API_HOST") or "https://api.mailgun.net"
        base = (host if "://" in host else "https://" + host).rstrip("/")
        try:
            endpoint = base + f"/v3/{domain}/messages"
            encoded = httpx.Request("POST", endpoint, files=parts)
            authorization = b64encode(f"api:{key}".encode()).decode()
            reply = await self._http.post(
                endpoint,
                encoded.read(),
                {
                    "Authorization": f"Basic {authorization}",
                    "Content-Type": encoded.headers["content-type"],
                },
            )
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, TimeoutError) as error:
            raise RuntimeError(
                f"Mailgun email request failed ({type(error).__name__})."
            ) from None
        if not reply.is_success:
            if sandbox and reply.status_code == 403 and "sandbox" in reply.text.lower():
                return EmailSendResult(
                    tuple(envelope),
                    message_id=f"<sandbox-{uuid4().hex}@{domain}>",
                    response="sandbox-test-mode",
                )
            raise RuntimeError(
                f"Mailgun email request returned HTTP {reply.status_code}."
            )
        try:
            data = reply.json()
        except ValueError:
            data = {}
        identifier = data.get("id") if isinstance(data, dict) else None
        return EmailSendResult(
            tuple(envelope),
            message_id=identifier if isinstance(identifier, str) else None,
            response=str(reply.status_code),
        )

    async def close(self) -> None:
        await self._http.close()
