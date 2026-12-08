"""Send Molecule email messages through Resend's HTTP API."""

import base64
import json
import os
import re
from collections.abc import Mapping
from typing import NotRequired, TypedDict

from molecule_api.analytics import Analytics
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
from molecule_api.http import ApiError
from molecule_api.secrets import Secrets

RESEND_DEFAULT_BASE_URL = "https://api.resend.com"
_UNQUOTED_NAME = re.compile(r"[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~.]*")
_RESEND_ERRORS = frozenset(
    {
        "application_error",
        "daily_quota_exceeded",
        "invalid_access",
        "invalid_api_key",
        "invalid_from_address",
        "invalid_parameter",
        "missing_api_key",
        "missing_required_field",
        "monthly_quota_exceeded",
        "not_found",
        "rate_limit_exceeded",
        "restricted_api_key",
        "validation_error",
    }
)


class ResendSendResponse(TypedDict):
    status: int
    id: NotRequired[str]


class ResendApiError(VendorError):
    """Expose the upstream status and recognized failure name without its response text."""

    def __init__(self, error: VendorError) -> None:
        super().__init__(
            error.code,
            str(error),
            error.status,
            retry_after_seconds=error.retry_after_seconds,
            vendor_code=error.vendor_code,
            retryable=error.retryable,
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
    if not _UNQUOTED_NAME.fullmatch(name):
        name = '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return f"{name} <{address}>"


def _recipients(items: Recipients) -> list[Recipient]:
    return [items] if isinstance(items, (str, Address)) else list(items)


def _attachment(item: Attachment) -> dict[str, str]:
    source = item.content
    if isinstance(source, bytes):
        content = source
    elif not isinstance(source, str):
        raise TypeError(
            "An email attachment stream has to be read before serialization"
        )
    else:
        match (item.encoding or "utf-8").lower():
            case "base64" | "base64url":
                value = re.sub(r"[^A-Za-z0-9+/_-]", "", source.partition("=")[0])
                if len(value) % 4 == 1:
                    value = value[:-1]
                content = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
            case "hex":
                prefix = re.match(r"(?:[0-9a-fA-F]{2})*", source)
                assert prefix is not None
                content = bytes.fromhex(prefix[0])
            case "binary" | "latin1" | "ascii":
                content = source.encode("utf-16-le", "surrogatepass")[::2]
            case "ucs2" | "ucs-2" | "utf16le" | "utf-16le":
                content = source.encode("utf-16-le", "surrogatepass")
            case _:
                content = (
                    source.encode("utf-16-le", "surrogatepass")
                    .decode("utf-16-le", "replace")
                    .encode()
                )
    result = {"filename": item.filename, "content": base64.b64encode(content).decode()}
    if item.content_type:
        result["content_type"] = item.content_type
    if item.cid:
        result["content_id"] = item.cid
    return result


class ResendClient:
    """Send normalized Resend requests with credentials resolved at call time."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 10,
        analytics: Analytics | None = None,
    ) -> None:
        self._api_key = api_key
        self._base_url = base_url
        self._timeout = timeout
        self.analytics = analytics

    def config_error(self, key: str) -> ApiError:
        if self.analytics is not None:
            return Secrets(self.analytics.bonds).config_not_configured_error(
                key, "email sending"
            )
        return ApiError(
            503,
            "config.notConfigured",
            f"{key} is not set — email sending is disabled.",
        )

    def api_key(self) -> str:
        key = (
            self._api_key if self._api_key is not None else os.getenv("RESEND_API_KEY")
        )
        if not key:
            raise self.config_error("RESEND_API_KEY")
        return key

    async def send(self, request: Mapping[str, object]) -> ResendSendResponse:
        try:
            key = self.api_key()
            self._check_address_lines(request)
            client = JsonHttpClient(
                self._base_url
                or os.getenv("RESEND_BASE_URL")
                or RESEND_DEFAULT_BASE_URL,
                timeout=self._timeout,
                known_error_codes=_RESEND_ERRORS,
                error_code_fields=("name",),
            )
            status, response = await client.request(
                "POST",
                "emails",
                body=dict(request),
                headers={"Authorization": f"Bearer {key}"},
                response_format="bytes",
            )
        except VendorError as error:
            self.record_failure("send", error)
            if error.status is not None:
                raise ResendApiError(error) from None
            raise
        except Exception as error:
            self.record_failure("send", error)
            raise
        try:
            payload = json.loads(response)
        except (ValueError, RecursionError):
            payload = None
        identifier = payload.get("id") if isinstance(payload, dict) else None
        result: ResendSendResponse = {"status": status}
        if isinstance(identifier, str):
            result["id"] = identifier
        return result

    def record_failure(self, operation: str, error: Exception) -> None:
        if self.analytics is not None:
            self.analytics.track_bond_failure("emails-resend", operation, error)

    @staticmethod
    def _check_address_lines(request: Mapping[str, object]) -> None:
        values = [request.get("from"), request.get("subject"), request.get("reply_to")]
        for field in ("to", "cc", "bcc"):
            addresses = request.get(field)
            if isinstance(addresses, (list, tuple)):
                values.extend(addresses)
        if any(
            isinstance(value, str) and ("\r" in value or "\n" in value)
            for value in values
        ):
            raise ValueError("Email addresses and subjects must fit on one line")


class ResendEmail:
    """Map Molecule email messages to the Resend transport."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        sender: str | None = None,
        timeout: float = 10,
    ) -> None:
        self._client = ResendClient(api_key=api_key, base_url=base_url, timeout=timeout)
        self._sender = sender

    def get_client(self) -> ResendClient:
        return self._client

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._client.analytics is None:
            self._client.analytics = analytics

    async def send_mail(self, message: EmailMessage) -> EmailSendResult:
        """Send recipients, optional headers and attachments, then return the delivery receipt."""
        try:
            self._client.api_key()
            payload, to = await self._request(message)
        except Exception as error:
            self._client.record_failure("prepare", error)
            raise
        result = await self._client.send(payload)
        return EmailSendResult(
            tuple(map(_address, to)),
            message_id=result.get("id"),
            response=str(result["status"]),
        )

    async def _request(
        self, message: EmailMessage
    ) -> tuple[dict[str, object], list[Recipient]]:
        sender = (
            _formatted(message.sender)
            if _address(message.sender).strip()
            else (self._sender or os.getenv("RESEND_FROM", "")).strip()
        )
        if not sender:
            raise self._client.config_error("RESEND_FROM")
        to = _recipients(message.to)
        cc = list(map(_formatted, _recipients(message.cc)))
        bcc = list(map(_formatted, _recipients(message.bcc)))
        recipients = list(map(_formatted, to))
        reply = _formatted(message.reply_to) if message.reply_to is not None else None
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
        return payload, to
