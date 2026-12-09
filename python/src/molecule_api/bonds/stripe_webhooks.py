"""Stripe-format webhook verification and subscription normalization."""

import hmac
import json
import re
from collections.abc import Mapping
from datetime import UTC, datetime
from time import time

from molecule_api.payments import (
    SubscriptionStatus,
    WebhookEvent,
    WebhookSubscription,
    is_active_status,
)

SIGNATURE_HEADER = "stripe-signature"
DEFAULT_TOLERANCE_SECONDS = 300
_TIMESTAMP = re.compile(r"[0-9]{1,16}", re.ASCII)
_SIGNATURE = re.compile(r"[0-9a-f]{64}", re.ASCII)
_SUBSCRIPTION_EVENT_TYPES = {
    "created": "created",
    "updated": "renewed",
    "resumed": "renewed",
    "pending_update_applied": "renewed",
    "deleted": "canceled",
    "paused": "paused",
    "pending_update_expired": "expired",
    "trial_will_end": "trial_ending",
}
_SUBSCRIPTION_STATUSES: Mapping[str, SubscriptionStatus] = {
    "active": "active",
    "canceled": "canceled",
    "incomplete": "pending",
    "incomplete_expired": "expired",
    "past_due": "past_due",
    "paused": "paused",
    "trialing": "trialing",
    "unpaid": "past_due",
}


def _signature(payload: bytes, secret: str, timestamp: int) -> str:
    return hmac.digest(
        secret.encode(), str(timestamp).encode() + b"." + payload, "sha256"
    ).hex()


def sign_webhook(payload: bytes, secret: str, timestamp: int) -> str:
    return f"t={timestamp},v1={_signature(payload, secret, timestamp)}"


def verify_webhook(
    payload: bytes,
    header: str,
    secret: str,
    *,
    now: float | None = None,
    tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
) -> bool:
    if not payload or not secret or not header:
        return False
    timestamps = []
    signatures = []
    for item in header.split(","):
        key, _, value = item.partition("=")
        key, value = key.strip(), value.strip()
        if key == "t":
            timestamps.append(value)
        elif key == "v1" and _SIGNATURE.fullmatch(value):
            signatures.append(value)
    if (
        len(timestamps) != 1
        or not _TIMESTAMP.fullmatch(timestamps[0])
        or not signatures
    ):
        return False
    timestamp = int(timestamps[0])
    if (
        tolerance_seconds > 0
        and abs(int(time() if now is None else now) - timestamp) > tolerance_seconds
    ):
        return False
    expected = _signature(payload, secret, timestamp)
    return any(hmac.compare_digest(expected, signature) for signature in signatures)


def read_signed_event(
    payload: bytes,
    header: str,
    secret: str,
    *,
    now: float | None = None,
    tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
) -> dict[str, object] | None:
    if not verify_webhook(
        payload, header, secret, now=now, tolerance_seconds=tolerance_seconds
    ):
        return None
    try:
        parsed = json.loads(payload)
    except (ValueError, RecursionError):
        return None
    return (
        parsed
        if isinstance(parsed, dict) and isinstance(parsed.get("type"), str)
        else None
    )


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _id(value: object) -> str | None:
    identifier = value.get("id") if isinstance(value, Mapping) else value
    return identifier if isinstance(identifier, str) and identifier else None


def period_iso(value: object) -> str | None:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not value:
        return None
    try:
        return (
            datetime.fromtimestamp(value, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (OverflowError, OSError, ValueError):
        return None


def normalize_subscription_status(raw_status: object) -> SubscriptionStatus:
    return (
        _SUBSCRIPTION_STATUSES.get(raw_status, "unknown")
        if isinstance(raw_status, str)
        else "unknown"
    )


def normalize_subscription_event(event: Mapping[str, object]) -> WebhookEvent:
    """Normalize a subscription event after verifying the signature on its raw bytes."""
    event_type = event.get("type")
    if not isinstance(event_type, str):
        raise TypeError("A payment webhook event requires a type.")
    prefix = "customer.subscription."
    if not event_type.startswith(prefix):
        return {"type": event_type}
    action = event_type.removeprefix(prefix)
    subscription = _object(_object(event.get("data")).get("object"))
    items = _object(subscription.get("items")).get("data")
    first = _object(items[0]) if isinstance(items, list) and items else {}
    price = _object(first.get("price"))
    raw_status = subscription.get("status")
    status = normalize_subscription_status(raw_status)
    data: WebhookSubscription = {
        "status": status,
        "isActive": is_active_status(status),
        "autoRenews": action != "deleted"
        and not (
            subscription.get("canceled_at") or subscription.get("cancel_at_period_end")
        ),
    }
    if (customer := _id(subscription.get("customer"))) is not None:
        data["customerId"] = customer
    if (transaction := _id(subscription.get("id"))) is not None:
        data["transactionId"] = transaction
    if (product := _id(price.get("product"))) is not None:
        data["productId"] = product
    if (price_id := _id(price.get("id"))) is not None:
        data["priceId"] = price_id
    period = first.get("current_period_end")
    if (
        expiry := period_iso(
            subscription.get("current_period_end") if period is None else period
        )
    ) is not None:
        data["expiresAt"] = expiry
    return {
        "type": _SUBSCRIPTION_EVENT_TYPES.get(action, event_type),
        "subscription": data,
    }
