"""Verify and normalize Mailgun inbound route callbacks."""

import hmac
import json
import os
import re
from collections.abc import Callable
from datetime import UTC, datetime
from hashlib import sha256
from time import time
from typing import Self
from urllib.parse import parse_qsl

from molecule_api.bond import BondRegistry
from molecule_api.bonds.account_http import as_text, object_data
from molecule_api.bonds.emails_inbound_wire import (
    OutboundReplies,
    combine_headers,
    mailbox_list,
    references,
    unwrap_message_id,
)
from molecule_api.emails_inbound import (
    InboundBody,
    InboundEmail,
    InboundEmailAttachment,
    InboundHeaders,
)

_DIGEST = re.compile(r"[0-9a-fA-F]{64}")
_INTEGER = re.compile(r"\s*([+-]?[0-9]{1,16})")
_DEFAULT_REPLAY = 300


def _integer(value: str | None) -> int | None:
    digits = _INTEGER.match(value or "")
    return int(digits[1]) if digits else None


def _form(body: InboundBody) -> dict[str, str]:
    if isinstance(body, (str, bytes)):
        result: dict[str, str] = {}
        source = (
            body.decode("utf-8", errors="replace") if isinstance(body, bytes) else body
        )
        for key, value in parse_qsl(source, keep_blank_values=True):
            result.setdefault(key, value)
        return result
    return {
        key: str(value).lower() if isinstance(value, bool) else str(value)
        for key, value in body.items()
        if value is not None
    }


def _decoded(raw: str | None) -> object:
    try:
        return json.loads(raw) if raw else None
    except (ValueError, RecursionError):
        return None


def _headers(raw: str | None) -> dict[str, str | list[str]]:
    data = _decoded(raw)
    if not isinstance(data, list):
        return {}
    return combine_headers(
        (item[0], item[1])
        for item in data
        if isinstance(item, list)
        and len(item) >= 2
        and isinstance(item[0], str)
        and isinstance(item[1], str)
    )


def _attachments(fields: dict[str, str]) -> list[InboundEmailAttachment]:
    count = _integer(fields.get("attachment-count")) or 0
    entries: list[tuple[int, InboundEmailAttachment]] = []
    for key, value in fields.items():
        if not key.startswith("attachment-"):
            continue
        suffix = key.removeprefix("attachment-")
        if (
            not re.fullmatch(r"[1-9][0-9]{0,15}", suffix)
            or not 1 <= int(suffix) <= count
        ):
            continue
        data = _decoded(value)
        if not isinstance(data, dict):
            continue
        attachment = object_data(data)
        item: InboundEmailAttachment = {
            "name": as_text(attachment.get("name"), key),
            "contentType": as_text(
                attachment.get("content-type"), "application/octet-stream"
            ),
            "contentBase64": as_text(attachment.get("content")),
        }
        if isinstance(size := attachment.get("size"), (int, float)) and not isinstance(
            size, bool
        ):
            item["sizeBytes"] = size
        if isinstance(content_id := attachment.get("content-id"), str):
            item["contentId"] = content_id
        entries.append((int(suffix), item))
    return [item for _, item in sorted(entries, key=lambda row: row[0])]


class MailgunInbound(OutboundReplies):
    def __init__(
        self,
        *,
        api_key: str | None = None,
        replay_window_seconds: int | None = None,
        bonds: BondRegistry | None = None,
        clock: Callable[[], float] = time,
    ) -> None:
        super().__init__(bonds)
        self._api_key = api_key
        window = (
            replay_window_seconds
            if replay_window_seconds is not None
            else _integer(os.getenv("MAILGUN_INBOUND_REPLAY_WINDOW_SECONDS"))
        )
        self._window = window if window is not None and window > 0 else _DEFAULT_REPLAY
        self._clock = clock

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def verify_signature(
        self, headers: InboundHeaders, body: bytes | str
    ) -> bool:
        key = (
            self._api_key if self._api_key is not None else os.getenv("MAILGUN_API_KEY")
        )
        if not key:
            raise ValueError(
                "Configure MAILGUN_API_KEY for inbound email verification."
            )
        form = _form(body)
        raw_stamp, token, signature = (
            form.get(field, "") for field in ("timestamp", "token", "signature")
        )
        stamp = _integer(raw_stamp)
        if (
            stamp is None
            or not token
            or not _DIGEST.fullmatch(signature)
            or abs(int(self._clock()) - stamp) > self._window
        ):
            return False
        expected = hmac.digest(key.encode(), (raw_stamp + token).encode(), "sha256")
        return hmac.compare_digest(expected, bytes.fromhex(signature))

    async def parse_webhook_payload(
        self, headers: InboundHeaders, body: InboundBody
    ) -> InboundEmail:
        form = _form(body)
        normalized_headers = _headers(form.get("message-headers"))
        message_id = unwrap_message_id(form.get("Message-Id", form.get("message-id")))
        sender = form.get("From", form.get("from", form.get("sender", "")))
        subject = form.get("Subject", form.get("subject", ""))
        date = normalized_headers.get("date", "")
        date_header = date[0] if isinstance(date, list) else date
        stamp = _integer(form.get("timestamp"))
        try:
            received = datetime.fromtimestamp(
                stamp if stamp is not None else self._clock(), UTC
            )
        except (OverflowError, ValueError, OSError):
            received = datetime.fromtimestamp(self._clock(), UTC)
        identifier = (
            message_id
            or "mailgun-"
            + sha256(f"{sender}\0{date_header}\0{subject}".encode()).hexdigest()[:32]
        )
        result: InboundEmail = {
            "id": identifier,
            "from": sender,
            "to": mailbox_list(
                form.get("To", form.get("to", form.get("recipient", "")))
            ),
            "subject": subject,
            "headers": normalized_headers,
            "receivedAt": received,
        }
        if cc := mailbox_list(form.get("Cc", form.get("cc", ""))):
            result["cc"] = cc
        if "body-plain" in form:
            result["textBody"] = form["body-plain"]
        if "body-html" in form:
            result["htmlBody"] = form["body-html"]
        if attachments := _attachments(form):
            result["attachments"] = attachments
        if message_id:
            result["messageId"] = message_id
        if reply_id := unwrap_message_id(
            form.get("In-Reply-To", form.get("in-reply-to"))
        ):
            result["inReplyTo"] = reply_id
        if thread := references(form.get("References", form.get("references"))):
            result["references"] = thread
        return result
