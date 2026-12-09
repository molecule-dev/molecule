"""Direct Web Push transport with encrypted payloads and VAPID authentication."""

import os
import re
from base64 import b64decode, urlsafe_b64encode
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from math import isfinite
from time import time
from typing import Protocol
from urllib.parse import urlsplit

import http_ece
import httpcore
import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from molecule_api.bonds.private_endpoint import encode_payload
from molecule_api.bonds.webhook_transport import PublicWebhookTransport
from molecule_api.http import ApiError
from molecule_api.push_notifications import (
    NotificationPayload,
    PushDeliveryError,
    PushSubscription,
    SendManyResult,
    SendOptions,
    SendResult,
    VapidConfig,
    VapidKeys,
    send_batch,
)
from molecule_api.secrets import SecretDefinition

_DEFAULT_TTL = 2_419_200
_TOPIC = re.compile(r"[A-Za-z0-9_-]{1,32}")
_URGENCIES = {"very-low", "low", "normal", "high"}


class WebPushTransport(Protocol):
    async def post_response(
        self, url: str, body: bytes, headers: Mapping[str, str], timeout: float
    ) -> httpx.Response: ...
    async def close(self) -> None: ...


def _unb64(value: str) -> bytes:
    return b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)


def _b64(data: bytes) -> str:
    return urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _public_bytes(key: ec.EllipticCurvePrivateKey) -> bytes:
    return key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)


def _vapid_subject(email: str) -> str:
    subject = email if email.startswith(("mailto:", "https:")) else f"mailto:{email}"
    parts = urlsplit(subject)
    if any(character.isspace() for character in subject) or not (
        (parts.scheme == "mailto" and "@" in parts.path)
        or (parts.scheme == "https" and parts.hostname and not parts.username)
    ):
        raise ValueError("The VAPID contact must be a mail address or HTTPS URL")
    return subject


@dataclass(frozen=True)
class _Identity:
    public: str
    private: ec.EllipticCurvePrivateKey = field(repr=False)
    subject: str

    @classmethod
    def from_config(cls, config: VapidConfig) -> "_Identity":
        subject = _vapid_subject(config.email)
        try:
            private_bytes = _unb64(config.private_key)
            if len(private_bytes) != 32:
                raise ValueError
            private = ec.derive_private_key(
                int.from_bytes(private_bytes, "big"), ec.SECP256R1()
            )
            if _public_bytes(private) != _unb64(config.public_key):
                raise ValueError
        except (TypeError, ValueError):
            raise ValueError("VAPID keys must be a matching P-256 key pair") from None
        return cls(_b64(_public_bytes(private)), private, subject)


def _delivery_headers(options: SendOptions | None) -> dict[str, str]:
    options = options or {}
    ttl = options.get("ttl", _DEFAULT_TTL)
    if type(ttl) is not int or ttl < 0:
        raise ValueError("The Web Push TTL must be a nonnegative integer")
    headers = {
        "TTL": str(ttl),
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
    }
    if "urgency" in options:
        urgency = options["urgency"]
        if urgency not in _URGENCIES:
            raise ValueError("Invalid Web Push urgency")
        headers["Urgency"] = urgency
    if "topic" in options:
        topic = options["topic"]
        if not isinstance(topic, str) or not _TOPIC.fullmatch(topic):
            raise ValueError("A Web Push topic must have 1 to 32 base64url characters")
        headers["Topic"] = topic
    return headers


class WebPush:
    secret_definitions = (
        SecretDefinition("VAPID_EMAIL", "VAPID contact address."),
        SecretDefinition("VAPID_PUBLIC_KEY", "Public browser subscription key."),
        SecretDefinition("VAPID_PRIVATE_KEY", "Private Web Push signing key."),
    )

    def __init__(
        self,
        *,
        transport: WebPushTransport | None = None,
        timeout: float = 15,
        clock: Callable[[], float] = time,
    ) -> None:
        if not isfinite(timeout) or timeout <= 0:
            raise ValueError("Web Push timeout must be positive and finite")
        self._transport = (
            transport if transport is not None else PublicWebhookTransport()
        )
        self._identity: _Identity | None = None
        self._timeout = timeout
        self._clock = clock

    def configure(self, config: VapidConfig | None = None) -> None:
        if config is None:
            public_key, private_key, email = (
                os.getenv(name)
                for name in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_EMAIL")
            )
            if not (public_key and private_key and email):
                return
            config = VapidConfig(
                public_key=public_key, private_key=private_key, email=email
            )
        self._identity = _Identity.from_config(config)

    def generate_vapid_keys(self) -> VapidKeys:
        private = ec.generate_private_key(ec.SECP256R1())
        return VapidKeys(
            _b64(_public_bytes(private)),
            _b64(private.private_numbers().private_value.to_bytes(32, "big")),
        )

    def get_public_key(self) -> str | None:
        return (
            self._identity.public
            if self._identity is not None
            else os.getenv("VAPID_PUBLIC_KEY")
        )

    async def send(
        self,
        subscription: PushSubscription,
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> SendResult:
        if self._identity is None:
            self.configure()
        identity = self._identity
        if identity is None:
            raise ApiError(
                503,
                "config.notConfigured",
                "Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY to enable push notifications.",
            )
        headers = _delivery_headers(options)
        endpoint = self._endpoint(subscription)
        try:
            keys = subscription["keys"]
            recipient = _unb64(keys["p256dh"])
            auth_secret = _unb64(keys["auth"])
            if len(recipient) != 65 or len(auth_secret) != 16:
                raise ValueError
            ephemeral = ec.generate_private_key(ec.SECP256R1())
            body = http_ece.encrypt(
                encode_payload(payload),
                private_key=ephemeral,
                dh=recipient,
                auth_secret=auth_secret,
                version="aes128gcm",
            )
        except (http_ece.ECEException, KeyError, ValueError, TypeError, RecursionError):
            raise ValueError(
                "The Web Push subscription keys or payload are invalid"
            ) from None
        token = jwt.encode(
            {
                "aud": f"https://{endpoint.netloc.decode()}",
                "exp": int(self._clock()) + 43_200,
                "sub": identity.subject,
            },
            identity.private,
            algorithm="ES256",
        )
        headers["Authorization"] = f"vapid t={token}, k={identity.public}"
        try:
            response = await self._transport.post_response(
                str(endpoint), body, headers, self._timeout
            )
        except (
            httpx.HTTPError,
            httpcore.NetworkError,
            httpcore.ProtocolError,
            httpcore.TimeoutException,
            TimeoutError,
            OSError,
            ValueError,
        ) as error:
            raise RuntimeError(
                f"Web Push delivery failed ({type(error).__name__})."
            ) from None
        result: SendResult = {
            "statusCode": response.status_code,
            "headers": dict(response.headers),
            "body": response.text,
        }
        if not response.is_success:
            raise PushDeliveryError(result)
        return result

    @staticmethod
    def _endpoint(subscription: PushSubscription) -> httpx.URL:
        try:
            endpoint = httpx.URL(subscription["endpoint"])
        except (httpx.InvalidURL, TypeError, KeyError):
            raise ValueError("The Web Push endpoint is invalid") from None
        if (
            endpoint.scheme != "https"
            or not endpoint.host
            or endpoint.userinfo
            or endpoint.fragment
        ):
            raise ValueError(
                "A Web Push endpoint must be an HTTPS URL without credentials"
            )
        return endpoint

    async def send_many(
        self,
        subscriptions: Sequence[PushSubscription],
        payload: NotificationPayload,
        options: SendOptions | None = None,
    ) -> list[SendManyResult]:
        return await send_batch(self.send, subscriptions, payload, options)

    async def close(self) -> None:
        await self._transport.close()
