"""Stripe Identity session management and authenticated verification events."""

import json
import os
from collections.abc import Callable, Mapping, Sequence
from math import isfinite
from time import time
from typing import Self
from urllib.parse import urlencode

from molecule_api.bonds.account_http import (
    AccountHttp,
    as_text,
    object_data,
    path_segment,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.stripe_webhooks import SIGNATURE_HEADER, verify_webhook
from molecule_api.kyc import (
    CreateKycSessionOptions,
    KycSession,
    KycSessionStatus,
    KycStatus,
    KycVerificationType,
    KycWebhookEvent,
    KycWebhookEventType,
    KycWebhookHeaders,
)

_SESSIONS = "/v1/identity/verification_sessions"
_TYPES: dict[str, KycVerificationType] = {
    "document": "document",
    "id_number": "id_number",
    "address": "address",
}
_STATUSES: dict[str, KycStatus] = {
    "verified": "verified",
    "canceled": "canceled",
    "processing": "processing",
    "requires_input": "requires_input",
    "requires_action": "requires_input",
}
_WEBHOOK_TYPES: dict[str, KycWebhookEventType] = {
    "identity.verification_session.verified": "verification.verified",
    "identity.verification_session.requires_input": "verification.requires_input",
    "identity.verification_session.canceled": "verification.canceled",
}


def _session_id(raw: Mapping[str, object]) -> str:
    identifier = as_text(raw.get("id"))
    if not identifier:
        raise VendorError(
            "UPSTREAM_ERROR", "Stripe Identity returned no verification session ID."
        )
    return identifier


def _signature(headers: KycWebhookHeaders) -> str | None:
    for key, value in headers.items():
        if key.lower() == SIGNATURE_HEADER:
            if isinstance(value, str):
                return value
            if isinstance(value, Sequence) and value:
                return value[0]
    return None


def _last_error(raw: Mapping[str, object]) -> tuple[str | None, str | None]:
    last_error = object_data(raw.get("last_error"))
    code, reason = last_error.get("code"), last_error.get("reason")
    return code if isinstance(code, str) else None, reason if isinstance(
        reason, str
    ) else None


def _status(raw: Mapping[str, object]) -> KycSessionStatus:
    result: KycSessionStatus = {
        "sessionId": _session_id(raw),
        "status": _STATUSES.get(as_text(raw.get("status")), "pending"),
    }
    if kind := _TYPES.get(as_text(raw.get("type"))):
        result["type"] = kind
    code, reason = _last_error(raw)
    if code is not None:
        result["lastErrorCode"] = code
    if reason is not None:
        result["lastErrorReason"] = reason
    return result


class StripeIdentity:
    def __init__(
        self,
        *,
        secret_key: str | None = None,
        webhook_secret: str | None = None,
        api_base_url: str | None = None,
        api_version: str = "2024-06-20",
        timeout_ms: float = 15_000,
        webhook_tolerance_seconds: int = 300,
        clock: Callable[[], float] = time,
    ) -> None:
        if webhook_tolerance_seconds < 0:
            raise ValueError("Stripe Identity webhook tolerance must be nonnegative.")
        self._key, self._webhook_secret = secret_key, webhook_secret
        self._version = api_version
        self._http = AccountHttp(
            api_base_url
            or os.getenv("STRIPE_IDENTITY_API_URL")
            or "https://api.stripe.com",
            timeout_ms,
            "Stripe Identity",
        )
        self._tolerance, self._clock = webhook_tolerance_seconds, clock

    @classmethod
    def from_environment(cls) -> Self:
        return cls()

    async def close(self) -> None:
        await self._http.close()

    def _secret(self, variable: str, explicit: str | None) -> str:
        value = explicit if explicit is not None else os.getenv(variable)
        if not value:
            raise ValueError(f"Configure {variable} for Stripe Identity.")
        return value

    async def _request(
        self, *, method: str, path: str, form: dict[str, str] | None = None
    ) -> Mapping[str, object]:
        key = self._secret("STRIPE_SECRET_KEY", self._key)
        headers = {
            "Authorization": "Bearer " + key,
            "Accept": "application/json",
            "Stripe-Version": self._version,
        }
        if method == "POST":
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        return await self._http.json(
            method,
            path,
            headers,
            urlencode(form).encode() if form is not None else None,
        )

    async def create_verification_session(
        self, options: CreateKycSessionOptions
    ) -> KycSession:
        metadata = {
            **options.get("metadata", {}),
            "molecule_user_id": options["userId"],
            "molecule_verification_type": options["type"],
        }
        form = {
            "type": options["type"],
            **{f"metadata[{key}]": value for key, value in metadata.items()},
        }
        if return_url := options.get("returnUrl"):
            form["return_url"] = return_url
        data = await self._request(method="POST", path=_SESSIONS, form=form)
        url = data.get("url")
        result: KycSession = {
            "sessionId": _session_id(data),
            "url": url if isinstance(url, str) else None,
        }
        expires = data.get("expires_at")
        if (
            isinstance(expires, (int, float))
            and not isinstance(expires, bool)
            and isfinite(expires)
            and expires
        ):
            result["expiresAt"] = int(expires * 1000)
        return result

    async def get_verification_status(self, session_id: str) -> KycSessionStatus:
        return _status(
            await self._request(
                method="GET", path=f"{_SESSIONS}/{path_segment(session_id)}"
            )
        )

    async def cancel_verification_session(self, session_id: str) -> KycSessionStatus:
        return _status(
            await self._request(
                method="POST", path=f"{_SESSIONS}/{path_segment(session_id)}/cancel"
            )
        )

    async def process_webhook(
        self, headers: KycWebhookHeaders, body: str | bytes
    ) -> KycWebhookEvent:
        key = self._secret("STRIPE_IDENTITY_WEBHOOK_SECRET", self._webhook_secret)
        signature = _signature(headers)
        if not signature:
            raise ValueError("Stripe Identity webhook signature missing.")
        content = body.encode() if isinstance(body, str) else body
        now = self._clock()
        if self._tolerance == 0 and not any(
            field.strip() == f"t={int(now)}" for field in signature.split(",")
        ):
            raise ValueError("Stripe Identity webhook signature expired.")
        if not verify_webhook(
            content, signature, key, now=now, tolerance_seconds=self._tolerance
        ):
            raise ValueError("Stripe Identity webhook signature rejected.")
        try:
            raw = json.loads(content)
        except (ValueError, RecursionError):
            raw = None
        if not isinstance(raw, dict):
            raise TypeError("Stripe Identity webhook payload is not a JSON object.")
        kind = _WEBHOOK_TYPES.get(as_text(raw.get("type")))
        if kind is None:
            raise ValueError("Stripe Identity webhook event type is unsupported.")
        session = object_data(object_data(raw.get("data")).get("object"))
        identifier = as_text(session.get("id"))
        if not identifier:
            raise ValueError(
                "Stripe Identity webhook payload is missing the session ID."
            )
        result: KycWebhookEvent = {"type": kind, "sessionId": identifier, "raw": raw}
        metadata = session.get("metadata")
        if isinstance(metadata, Mapping):
            result["metadata"] = {
                key: value
                for key, value in metadata.items()
                if isinstance(key, str) and isinstance(value, str)
            }
            if user := result["metadata"].get("molecule_user_id"):
                result["userId"] = user
        if verification_type := _TYPES.get(as_text(session.get("type"))):
            result["verificationType"] = verification_type
        code, reason = _last_error(session)
        if code is not None:
            result["lastErrorCode"] = code
        if reason is not None:
            result["lastErrorReason"] = reason
        return result
