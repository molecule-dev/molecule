"""Verify AWS SNS receipt callbacks and normalize SES email notifications."""

import asyncio
import json
import os
import re
from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from email import policy
from email.headerregistry import AddressHeader
from email.parser import BytesParser
from email.utils import getaddresses, parsedate_to_datetime
from typing import Self
from urllib.parse import urlsplit

import httpx
from cryptography import x509
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from molecule_api.bond import BondRegistry
from molecule_api.bonds.account_http import as_text, object_data
from molecule_api.bonds.emails_inbound_wire import (
    OutboundReplies,
    combine_headers,
    references,
    unwrap_message_id,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.emails_inbound import (
    InboundBody,
    InboundEmail,
    InboundEmailAttachment,
    InboundHeaders,
)
from molecule_api.http import ApiError

_SNS_HOST = re.compile(r"sns\.[a-z]{2}(?:-gov)?-[a-z]+-[0-9]+\.amazonaws\.com(?:\.cn)?")
_ACCOUNT = re.compile(r"[0-9]{12}")
_CONFIRMATION = {"SubscriptionConfirmation", "UnsubscribeConfirmation"}
_REQUIRED = (
    "Type",
    "MessageId",
    "Message",
    "Timestamp",
    "Signature",
    "SigningCertURL",
    "SignatureVersion",
)
_CERTIFICATE_LIMIT = 1024 * 1024
_STRUCTURED_HEADERS = {"content-type", "content-disposition", "date", "dkim-signature"}
_ALGORITHMS: dict[str, hashes.HashAlgorithm] = {
    "1": hashes.SHA1(),
    "2": hashes.SHA256(),
}


def is_allowed_signing_cert_url(value: str) -> bool:
    try:
        url = urlsplit(value)
        return bool(
            url.scheme == "https"
            and url.hostname
            and _SNS_HOST.fullmatch(url.hostname)
            and url.port in (None, 443)
            and not url.username
            and not url.password
            and not url.query
            and not url.fragment
            and url.path.lower().endswith(".pem")
        )
    except ValueError:
        return False


def build_sns_canonical_string(data: Mapping[str, object]) -> str:
    keys = (
        (
            "Message",
            "MessageId",
            "SubscribeURL",
            "Timestamp",
            "Token",
            "TopicArn",
            "Type",
        )
        if data.get("Type") in _CONFIRMATION
        else ("Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type")
    )
    return "".join(
        f"{key}\n{value}\n" for key in keys if isinstance(value := data.get(key), str)
    )


def _payload(body: InboundBody) -> Mapping[str, object]:
    raw = json.loads(body) if isinstance(body, (str, bytes)) else body
    data = object_data(raw)
    if not all(isinstance(data.get(key), str) for key in _REQUIRED):
        raise ValueError("SES callback is missing SNS envelope fields.")
    return data


def _stamp(value: object) -> datetime:
    if isinstance(value, str) and value:
        try:
            stamp = datetime.fromisoformat(value)
            return stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)
        except (ValueError, OverflowError):
            pass
    return datetime.now(UTC)


def _date_header(value: str) -> datetime:
    try:
        stamp = parsedate_to_datetime(value)
        return stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)
    except (ValueError, TypeError, OverflowError):
        return datetime.now(UTC)


def _text_list(value: object) -> list[str]:
    return (
        [item for item in value if isinstance(item, str)]
        if isinstance(value, list)
        else []
    )


def _quoted_display_name(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _mime_header(value: str) -> str:
    if not isinstance(value, AddressHeader):
        return str(value)
    groups = []
    for group in value.groups:
        members = ", ".join(
            (
                f"{_quoted_display_name(address.display_name)} <{address.addr_spec}>"
                if address.display_name
                else address.addr_spec
            )
            for address in group.addresses
        )
        groups.append(
            f"{_quoted_display_name(group.display_name)}: {members};"
            if group.display_name
            else members
        )
    return ", ".join(groups)


def _mime(
    raw: bytes | str, identifier: str | None, received: datetime | None
) -> InboundEmail:
    buffer = raw.encode() if isinstance(raw, str) else raw
    message = BytesParser(policy=policy.default).parsebytes(buffer)
    message_id = unwrap_message_id(message.get("Message-ID"))
    result: InboundEmail = {
        "id": identifier
        or message_id
        or f"ses-{int(datetime.now(UTC).timestamp() * 1000)}",
        "from": _mime_header(message.get("From", "")),
        "to": [
            address for _, address in getaddresses(message.get_all("To", [])) if address
        ],
        "subject": as_text(message.get("Subject")),
        "headers": combine_headers(
            (name, _mime_header(value))
            for name, value in message.items()
            if name.lower() not in _STRUCTURED_HEADERS
            and not name.lower().startswith("list-")
        ),
        "receivedAt": received or _date_header(as_text(message.get("Date"))),
    }
    for key, subtype in (("textBody", "plain"), ("htmlBody", "html")):
        part = message.get_body(preferencelist=(subtype,))
        if part is not None and isinstance(content := part.get_content(), str):
            if key == "textBody":
                result["textBody"] = content
            else:
                result["htmlBody"] = content
    if cc := [
        address for _, address in getaddresses(message.get_all("Cc", [])) if address
    ]:
        result["cc"] = cc
    attachments: list[InboundEmailAttachment] = []
    for part in message.walk():
        if part.is_multipart() or not (
            part.get_filename()
            or part.get_content_disposition() == "attachment"
            or part.get("Content-ID")
        ):
            continue
        data = part.get_payload(decode=True)
        content = data if isinstance(data, bytes) else b""
        attachment: InboundEmailAttachment = {
            "name": part.get_filename() or "attachment",
            "contentType": part.get_content_type(),
            "contentBase64": b64encode(content).decode("ascii"),
            "sizeBytes": len(content),
        }
        if content_id := unwrap_message_id(part.get("Content-ID")):
            attachment["contentId"] = content_id
        attachments.append(attachment)
    if attachments:
        result["attachments"] = attachments
    if message_id:
        result["messageId"] = message_id
    if in_reply_to := unwrap_message_id(message.get("In-Reply-To")):
        result["inReplyTo"] = in_reply_to
    if thread := references(message.get("References")):
        result["references"] = thread
    return result


async def parse_raw_mime_content(
    raw: bytes | str,
    *,
    identifier: str | None = None,
    received_at: datetime | None = None,
) -> InboundEmail:
    return await asyncio.to_thread(_mime, raw, identifier, received_at)


def _headers(
    mail: Mapping[str, object], common: Mapping[str, object]
) -> dict[str, str | list[str]]:
    raw = mail.get("headers")
    pairs = []
    if isinstance(raw, list):
        for item in raw:
            row = object_data(item)
            name, value = row.get("name"), row.get("value")
            if isinstance(name, str) and isinstance(value, str):
                pairs.append((name, value))
    result = combine_headers(pairs)
    for name, field in (
        ("subject", "subject"),
        ("message-id", "messageId"),
        ("in-reply-to", "inReplyTo"),
        ("references", "references"),
    ):
        if name not in result and isinstance(value := common.get(field), str):
            result[name] = value
    return result


class SesInbound(OutboundReplies):
    def __init__(
        self,
        *,
        topic_arn: str | None = None,
        account_id: str | None = None,
        bonds: BondRegistry | None = None,
        fetch_certificate: Callable[[str], Awaitable[bytes]] | None = None,
    ) -> None:
        super().__init__(bonds)
        self._topic, self._account = topic_arn, account_id
        self._http = PrivateEndpoint(5)
        self._fetch = fetch_certificate or self._fetch_certificate
        self._cache: OrderedDict[str, rsa.RSAPublicKey] = OrderedDict()

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._http.close()

    async def _fetch_certificate(self, url: str) -> bytes:
        async with (
            asyncio.timeout(5),
            self._http.stream(
                "GET", url, None, {"Accept": "application/x-pem-file, */*"}
            ) as response,
        ):
            if not response.is_success:
                return b""
            pem = bytearray()
            async for chunk in response.aiter_bytes():
                if len(pem) + len(chunk) > _CERTIFICATE_LIMIT:
                    return b""
                pem.extend(chunk)
            return bytes(pem)

    async def _key(self, url: str) -> rsa.RSAPublicKey | None:
        if cached := self._cache.get(url):
            self._cache.move_to_end(url)
            return cached
        try:
            pem = await self._fetch(url)
            key = x509.load_pem_x509_certificate(pem).public_key()
        except (
            ValueError,
            httpx.HTTPError,
            httpx.InvalidURL,
            TimeoutError,
            UnsupportedAlgorithm,
        ):
            return None
        if not isinstance(key, rsa.RSAPublicKey):
            return None
        self._cache[url] = key
        if len(self._cache) > 64:
            self._cache.popitem(last=False)
        return key

    async def verify_signature(
        self, headers: InboundHeaders, body: bytes | str
    ) -> bool:
        try:
            data = _payload(body)
        except (ValueError, RecursionError):
            return False
        topic = (
            self._topic
            if self._topic is not None
            else os.getenv("AWS_SES_INBOUND_TOPIC_ARN")
        )
        account = (
            self._account
            if self._account is not None
            else os.getenv("AWS_SES_INBOUND_ACCOUNT_ID")
        )
        if not topic and not account:
            raise ApiError(
                503,
                "config.notConfigured",
                "Configure AWS_SES_INBOUND_TOPIC_ARN or AWS_SES_INBOUND_ACCOUNT_ID for SES inbound verification.",
            )
        actual = as_text(data.get("TopicArn"))
        parts = actual.split(":")
        account_match = bool(
            account
            and _ACCOUNT.fullmatch(account)
            and len(parts) == 6
            and parts[:1] == ["arn"]
            and parts[2] == "sns"
            and parts[4] == account
        )
        if not (topic and actual == topic) and not account_match:
            return False
        if data.get("Type") not in _CONFIRMATION | {"Notification"}:
            return False
        url = as_text(data.get("SigningCertURL"))
        algorithm = _ALGORITHMS.get(as_text(data.get("SignatureVersion")))
        if algorithm is None or not is_allowed_signing_cert_url(url):
            return False
        try:
            signature = b64decode(as_text(data.get("Signature")), validate=True)
            if not signature or (key := await self._key(url)) is None:
                return False
            key.verify(
                signature,
                build_sns_canonical_string(data).encode(),
                padding.PKCS1v15(),
                algorithm,
            )
        except (Base64Error, InvalidSignature, ValueError, UnsupportedAlgorithm):
            return False
        return True

    async def parse_webhook_payload(
        self, headers: InboundHeaders, body: InboundBody
    ) -> InboundEmail:
        try:
            data = _payload(body)
        except (ValueError, RecursionError):
            raise ValueError(
                "SES inbound webhook is missing a valid SNS envelope."
            ) from None
        kind = as_text(data.get("Type"))
        if kind in _CONFIRMATION:
            subscription = as_text(data.get("SubscribeURL"))
            return {
                "id": as_text(data.get("MessageId")),
                "from": "",
                "to": [],
                "subject": "__sns:" + kind,
                "headers": (
                    {"x-sns-subscribe-url": subscription} if subscription else {}
                ),
                "receivedAt": _stamp(data.get("Timestamp")),
            }
        try:
            nested = object_data(json.loads(as_text(data.get("Message"))))
        except (ValueError, RecursionError):
            raise ValueError("SES notification Message is not valid JSON.") from None
        mail = object_data(nested.get("mail"))
        if not mail:
            raise ValueError("SES notification is missing its mail object.")
        identifier = as_text(mail.get("messageId"))
        stamp = _stamp(mail.get("timestamp"))
        if content := as_text(nested.get("content")):
            try:
                raw = b64decode(content)
            except (Base64Error, ValueError):
                raise ValueError(
                    "SES notification content is not valid base64."
                ) from None
            result = await parse_raw_mime_content(
                raw, identifier=identifier, received_at=stamp
            )
            result.setdefault("messageId", identifier)
            return result
        common = object_data(mail.get("commonHeaders"))
        senders = _text_list(common.get("from"))
        result = {
            "id": identifier,
            "from": senders[0] if senders else as_text(mail.get("source")),
            "to": _text_list(common.get("to")) or _text_list(mail.get("destination")),
            "subject": as_text(common.get("subject")),
            "headers": _headers(mail, common),
            "receivedAt": stamp,
            "messageId": unwrap_message_id(common.get("messageId")) or identifier,
        }
        if cc := _text_list(common.get("cc")):
            result["cc"] = cc
        if reply_id := unwrap_message_id(common.get("inReplyTo")):
            result["inReplyTo"] = reply_id
        if thread := references(common.get("references")):
            result["references"] = thread
        return result
