"""AgentMail webhooks, signed attachments, and threaded replies."""

import asyncio
import hmac
import json
import os
import re
from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from math import ceil, isfinite
from time import time
from typing import Self

import httpcore
import httpx

from molecule_api.bonds.account_http import (
    AccountHttp,
    as_text,
    object_data,
    path_segment,
)
from molecule_api.bonds.emails_inbound_wire import combine_headers
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.bonds.public_network import PublicNetwork
from molecule_api.emails_inbound import (
    InboundBody,
    InboundEmail,
    InboundEmailAttachment,
    InboundEmailReply,
    InboundEmailReplyResult,
    InboundHeaders,
)
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition

_DEFAULT_WINDOW = 300
_MEMO_LIMIT = 1000
_MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024
_TIMESTAMP = re.compile(r"[0-9]{1,16}")
_ERROR_CODES = frozenset(
    {
        "unknown_api_key",
        "invalid_api_key",
        "rate_limit_exceeded",
        "not_found",
        "bad_request",
        "validation_error",
        "unauthorized",
        "forbidden",
        "conflict",
    }
)
_ERROR_NAMES = frozenset(
    {
        "BadRequestError",
        "UnauthorizedError",
        "ForbiddenError",
        "NotFoundError",
        "ConflictError",
        "RateLimitError",
        "RateLimitExceededError",
        "ValidationError",
    }
)


class AgentMailApiError(VendorError):
    """Provide structured vendor diagnostics without retaining raw response text."""

    def __init__(
        self,
        status: int,
        *,
        code: str | None = None,
        error_name: str | None = None,
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(
            "RATE_LIMITED" if status == 429 else "UPSTREAM_ERROR",
            f"AgentMail request returned HTTP {status}.",
            status,
            vendor_code=code,
            retry_after_seconds=retry_after_seconds,
        )
        self.status_code = status
        self.error_name = error_name


def _retry_after(value: str, now: float) -> int | None:
    cleaned = value.strip()
    if not cleaned:
        return None
    if _TIMESTAMP.fullmatch(cleaned):
        return int(cleaned)
    try:
        date = parsedate_to_datetime(cleaned)
        date = date.replace(tzinfo=date.tzinfo or UTC)
        return max(0, ceil(date.timestamp() - now))
    except (ValueError, OverflowError, OSError):
        return None


def _header(headers: InboundHeaders, name: str) -> str | None:
    for key, value in headers.items():
        if key.lower() == name and value is not None:
            return value if isinstance(value, str) else ", ".join(value)
    return None


def _decode(value: str) -> bytes:
    try:
        return b64decode(value + "=" * (-len(value) % 4), validate=True)
    except (Base64Error, ValueError):
        return b""


def _addresses(value: object) -> list[str]:
    values = value if isinstance(value, list) else [value]
    return [
        address
        for item in values
        if isinstance(item, str) and (address := item.strip())
    ]


def _message_id(value: object) -> str | None:
    return as_text(value).strip().removeprefix("<").removesuffix(">").strip() or None


def _stamp(value: object) -> datetime | None:
    if isinstance(value, str) and value:
        try:
            stamp = datetime.fromisoformat(value)
            return stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)
        except (ValueError, OverflowError):
            return None
    return None


def _window(value: int | None) -> int:
    if value is not None and value > 0:
        return value
    raw = os.getenv("AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS", "")
    match = re.match(r"\s*[0-9]{1,16}", raw)
    return (int(match[0]) or _DEFAULT_WINDOW) if match else _DEFAULT_WINDOW


async def _public_attachment(value: str) -> bytes:
    try:
        url = httpx.URL(value)
        async with (
            asyncio.timeout(60),
            httpcore.AsyncConnectionPool(network_backend=PublicNetwork()) as pool,
        ):
            for _ in range(4):
                if (
                    url.scheme != "https"
                    or not url.host
                    or url.userinfo
                    or url.fragment
                ):
                    break
                async with pool.stream(
                    "GET", str(url), headers={"Accept-Encoding": "identity"}
                ) as response:
                    if response.status in {301, 302, 303, 307, 308}:
                        location = next(
                            (
                                value
                                for key, value in response.headers
                                if key.lower() == b"location"
                            ),
                            b"",
                        )
                        if not location:
                            break
                        url = url.join(location.decode("ascii"))
                        continue
                    if not 200 <= response.status < 300:
                        raise VendorError(
                            "UPSTREAM_ERROR",
                            "AgentMail attachment download was refused.",
                            response.status,
                        )
                    result = bytearray()
                    async for chunk in response.aiter_stream():
                        if len(result) + len(chunk) > _MAX_ATTACHMENT_BYTES:
                            raise VendorError(
                                "UPSTREAM_ERROR",
                                "AgentMail attachment exceeds the size limit.",
                            )
                        result.extend(chunk)
                    return bytes(result)
    except (
        httpcore.NetworkError,
        httpcore.ProtocolError,
        httpcore.TimeoutException,
        httpx.InvalidURL,
        TimeoutError,
        UnicodeError,
        ValueError,
    ):
        pass
    raise VendorError(
        "UPSTREAM_ERROR", "AgentMail attachment download could not complete."
    )


class AgentMailInbound:
    secret_definitions = (
        SecretDefinition(
            "AGENTMAIL_API_KEY",
            "AgentMail API key.",
            help_url="https://console.agentmail.to",
        ),
        SecretDefinition(
            "AGENTMAIL_WEBHOOK_SECRET",
            "AgentMail webhook signing secret.",
            help_url="https://docs.agentmail.to/webhook-verification",
        ),
        SecretDefinition(
            "AGENTMAIL_INBOX_ID",
            "Inbox this deployment receives mail for.",
            required=False,
        ),
        SecretDefinition(
            "AGENTMAIL_BASE_URL", "AgentMail regional endpoint.", required=False
        ),
        SecretDefinition(
            "AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS",
            "Maximum webhook replay window in seconds.",
            required=False,
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        webhook_secret: str | None = None,
        inbox_id: str | None = None,
        base_url: str | None = None,
        replay_window_seconds: int | None = None,
        clock: Callable[[], float] = time,
        attachment_fetch: Callable[[str], Awaitable[bytes]] = _public_attachment,
    ) -> None:
        self._api_key, self._webhook_secret = api_key, webhook_secret
        self._inbox = inbox_id.strip() if inbox_id else None
        self._window = _window(replay_window_seconds)
        self._clock = clock
        self._download = attachment_fetch
        self._memo: OrderedDict[str, str] = OrderedDict()
        self._http = AccountHttp(
            base_url or os.getenv("AGENTMAIL_BASE_URL") or "https://api.agentmail.to",
            15_000,
            "AgentMail",
        )

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._http.close()

    def supports_reply(self) -> bool:
        return True

    def _inbox_id(self) -> str | None:
        return self._inbox or (os.getenv("AGENTMAIL_INBOX_ID") or "").strip() or None

    def _credential(self, name: str, value: str | None) -> str:
        secret = value if value is not None else os.getenv(name)
        if not secret:
            raise ApiError(
                503,
                "config.notConfigured",
                f"Configure {name} for AgentMail inbound email.",
            )
        return secret

    async def verify_signature(
        self, headers: InboundHeaders, body: bytes | str
    ) -> bool:
        secret = self._credential("AGENTMAIL_WEBHOOK_SECRET", self._webhook_secret)
        identifier = _header(headers, "svix-id") or _header(headers, "webhook-id")
        timestamp = _header(headers, "svix-timestamp") or _header(
            headers, "webhook-timestamp"
        )
        signatures = _header(headers, "svix-signature") or _header(
            headers, "webhook-signature"
        )
        if (
            not identifier
            or not signatures
            or not timestamp
            or not _TIMESTAMP.fullmatch(timestamp)
        ):
            return False
        if abs(int(self._clock()) - int(timestamp)) > self._window:
            return False
        key = _decode(secret.strip().removeprefix("whsec_"))
        if not key:
            return False
        raw = body.encode() if isinstance(body, str) else body
        digest = hmac.digest(key, f"{identifier}.{timestamp}.".encode() + raw, "sha256")
        return any(
            hmac.compare_digest(digest, _decode(candidate[3:]))
            for candidate in signatures.split()
            if candidate.startswith("v1,")
        )

    async def request(
        self, method: str, path: str, body: object | None = None
    ) -> Mapping[str, object]:
        if method not in {"GET", "POST"} or not path.startswith("/"):
            raise ValueError(
                "AgentMail requires GET or POST and a path beginning with '/'."
            )
        headers = {
            "Accept": "application/json",
            "Authorization": "Bearer "
            + self._credential("AGENTMAIL_API_KEY", self._api_key),
        }
        if body is not None:
            headers["Content-Type"] = "application/json"
        return await self._http.json(
            method,
            path,
            headers,
            encode_payload(body) if body is not None else None,
            http_error=self._error,
        )

    async def _error(self, response: httpx.Response) -> AgentMailApiError:
        envelope: Mapping[str, object] = {}
        try:
            async for chunk in response.aiter_bytes(chunk_size=8192):
                envelope = object_data(json.loads(chunk))
                break
        except (ValueError, RecursionError, httpx.HTTPError):
            pass
        code, name = as_text(envelope.get("code")), as_text(envelope.get("name"))
        return AgentMailApiError(
            response.status_code,
            code=code if code in _ERROR_CODES else None,
            error_name=name if name in _ERROR_NAMES else None,
            retry_after_seconds=_retry_after(
                response.headers.get("Retry-After", ""), self._clock()
            ),
        )

    @staticmethod
    def message_path(inbox: str, message: str) -> str:
        return f"/v0/inboxes/{path_segment(inbox)}/messages/{path_segment(message)}"

    async def get_message(self, inbox: str, message: str) -> Mapping[str, object]:
        return await self.request("GET", self.message_path(inbox, message))

    async def get_attachment_download(
        self, inbox: str, message: str, attachment: str
    ) -> Mapping[str, object]:
        path = self.message_path(inbox, message)
        return await self.request(
            "GET", f"{path}/attachments/{path_segment(attachment)}"
        )

    async def download_attachment(
        self, inbox: str, message: str, attachment: str
    ) -> tuple[Mapping[str, object], bytes]:
        metadata = await self.get_attachment_download(inbox, message, attachment)
        if not (url := as_text(metadata.get("download_url"))):
            raise VendorError(
                "UPSTREAM_ERROR", "AgentMail returned no attachment download URL."
            )
        return metadata, await self._download(url)

    async def reply_to_message(
        self, inbox: str, message: str, body: Mapping[str, object]
    ) -> Mapping[str, object]:
        return await self.request(
            "POST", self.message_path(inbox, message) + "/reply", dict(body)
        )

    async def _attachments(
        self, message: Mapping[str, object], inbox: str, message_id: str
    ) -> list[InboundEmailAttachment]:
        raw = message.get("attachments")
        result: list[InboundEmailAttachment] = []
        if not isinstance(raw, list):
            return result
        for item in raw:
            meta = object_data(item)
            if not (identifier := as_text(meta.get("attachment_id"))):
                continue
            _, data = await self.download_attachment(inbox, message_id, identifier)
            entry: InboundEmailAttachment = {
                "name": as_text(meta.get("filename")) or identifier,
                "contentType": as_text(meta.get("content_type"))
                or "application/octet-stream",
                "contentBase64": b64encode(data).decode("ascii"),
            }
            size = meta.get("size")
            if (
                isinstance(size, (int, float))
                and not isinstance(size, bool)
                and isfinite(size)
            ):
                entry["sizeBytes"] = size
            if content_id := as_text(meta.get("content_id")):
                entry["contentId"] = content_id
            result.append(entry)
        return result

    async def parse_webhook_payload(
        self, headers: InboundHeaders, body: InboundBody
    ) -> InboundEmail:
        try:
            payload = json.loads(body) if isinstance(body, (str, bytes)) else body
        except (ValueError, RecursionError):
            raise ValueError("AgentMail webhook body is not valid JSON.") from None
        event = object_data(payload)
        if not as_text(event.get("event_type")).startswith("message.received"):
            raise ValueError(
                "AgentMail webhook is missing an inbound message event type."
            )
        message = object_data(event.get("message"))
        inbox, identifier = (
            as_text(message.get("inbox_id")),
            as_text(message.get("message_id")),
        )
        if not inbox or not identifier:
            raise ValueError("AgentMail webhook is missing the inbox or message ID.")
        configured = self._inbox_id()
        if configured is not None and inbox != configured:
            raise ValueError("AgentMail webhook is for a different inbox.")
        if not isinstance(message.get("text"), str) and not isinstance(
            message.get("html"), str
        ):
            message = {**message, **await self.get_message(inbox, identifier)}
        sender = message.get("from")
        senders = _addresses(sender if sender is not None else message.get("from_"))
        headers = combine_headers(
            (name, entry)
            for name, value in object_data(message.get("headers")).items()
            for entry in (value if isinstance(value, list) else [value])
            if isinstance(name, str) and isinstance(entry, str)
        )
        result: InboundEmail = {
            "id": identifier,
            "from": senders[0] if senders else "",
            "to": _addresses(message.get("to")),
            "subject": as_text(message.get("subject")),
            "headers": headers,
            "receivedAt": _stamp(message.get("timestamp"))
            or _stamp(message.get("created_at"))
            or datetime.fromtimestamp(self._clock(), UTC),
        }
        if cc := _addresses(message.get("cc")):
            result["cc"] = cc
        if isinstance(plain := message.get("text"), str):
            result["textBody"] = plain
        if isinstance(html := message.get("html"), str):
            result["htmlBody"] = html
        if attachments := await self._attachments(message, inbox, identifier):
            result["attachments"] = attachments
        if message_id := _message_id(identifier):
            result["messageId"] = message_id
        if reply_id := _message_id(message.get("in_reply_to")):
            result["inReplyTo"] = reply_id
        if references := [
            mid
            for item in _addresses(message.get("references"))
            if (mid := _message_id(item))
        ]:
            result["references"] = references
        self._memo[identifier] = inbox
        self._memo.move_to_end(identifier)
        if len(self._memo) > _MEMO_LIMIT:
            self._memo.popitem(last=False)
        return result

    async def reply_to(
        self, email: InboundEmail, reply: InboundEmailReply
    ) -> InboundEmailReplyResult:
        inbox = self._inbox_id() or self._memo.get(email["id"])
        if not inbox:
            raise ValueError(
                "Set AGENTMAIL_INBOX_ID to reply after the message inbox mapping expires."
            )
        body: dict[str, object] = {}
        if email["from"]:
            body["to"] = email["from"]
        if "textBody" in reply:
            body["text"] = reply["textBody"]
        if "htmlBody" in reply:
            body["html"] = reply["htmlBody"]
        if reply.get("headers"):
            body["headers"] = reply["headers"]
        if attachments := reply.get("attachments"):
            body["attachments"] = [
                {
                    "filename": attachment["name"],
                    "content_type": attachment["contentType"],
                    "content": attachment["contentBase64"],
                    **(
                        {
                            "content_id": attachment["contentId"],
                            "content_disposition": "inline",
                        }
                        if "contentId" in attachment
                        else {}
                    ),
                }
                for attachment in attachments
            ]
        raw = await self.reply_to_message(inbox, email["id"], body)
        return {"id": as_text(raw.get("message_id"))}
