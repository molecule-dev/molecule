"""RevenueCat subscription verification and authenticated webhook normalization."""

import hmac
import json
import os
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from math import isfinite
from time import time
from urllib.parse import quote, urlsplit

import httpx
from fastapi import Request

from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.bonds.stripe_webhooks import period_iso, verify_webhook
from molecule_api.payments import (
    NormalizedSubscription,
    SubscriptionStatus,
    VerifiedSubscription,
    WebhookEvent,
    WebhookSubscription,
    is_active_status,
)
from molecule_api.secrets import SecretDefinition, Secrets

SIGNATURE_HEADER = "x-revenuecat-webhook-signature"
_EVENTS = {
    "INITIAL_PURCHASE": "created",
    "NON_RENEWING_PURCHASE": "created",
    "RENEWAL": "renewed",
    "UNCANCELLATION": "renewed",
    "PRODUCT_CHANGE": "renewed",
    "SUBSCRIPTION_EXTENDED": "renewed",
    "REFUND_REVERSED": "renewed",
    "TEMPORARY_ENTITLEMENT_GRANT": "renewed",
    "EXPIRATION": "expired",
    "SUBSCRIPTION_PAUSED": "paused",
    "BILLING_ISSUE": "billing_issue",
}
_ACCOUNT_EVENTS = {
    "TRANSFER",
    "INVOICE_ISSUANCE",
    "SUBSCRIBER_ALIAS",
    "EXPERIMENT_ENROLLMENT",
    "VIRTUAL_CURRENCY_TRANSACTION",
}
_NON_RENEWING = {
    "NON_RENEWING_PURCHASE",
    "CANCELLATION",
    "EXPIRATION",
    "SUBSCRIPTION_PAUSED",
    "BILLING_ISSUE",
    "TEMPORARY_ENTITLEMENT_GRANT",
}
type SubscriberIdResolver = Callable[[str], Awaitable[str | None]]


def _verify_signature(payload: bytes, header: str, secret: str, now: float) -> bool:
    try:
        tolerance = float(os.getenv("REVENUECAT_WEBHOOK_TOLERANCE_SECONDS", "300"))
    except ValueError:
        tolerance = 300
    if not isfinite(tolerance):
        tolerance = 300
    if not verify_webhook(payload, header, secret, now=now, tolerance_seconds=0):
        return False
    for part in header.split(","):
        key, _, value = part.partition("=")
        if key.strip() == "t":
            return abs(now - int(value)) <= tolerance
    return False


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _ms(value: object) -> int | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        date = datetime.fromisoformat(value)
        if date.tzinfo is None:
            date = date.replace(tzinfo=UTC)
        return int(date.timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        return None


def effective_expiry(subscription: Mapping[str, object]) -> int | None:
    return max(
        (
            value
            for key in ("expires_date", "grace_period_expires_date")
            if (value := _ms(subscription.get(key))) is not None
        ),
        default=None,
    )


def _store_transaction_id(subscription: Mapping[str, object]) -> str | None:
    value = subscription.get("store_transaction_id")
    if type(value) is int:
        return str(value)
    return _text(value)


def _subscription_for(
    subscriber: Mapping[str, object],
    identifier: str,
) -> tuple[str, str | None, Mapping[str, object]] | None:
    entitlements = _object(subscriber.get("entitlements"))
    subscriptions = _object(subscriber.get("subscriptions"))
    if identifier in entitlements:
        product = _text(_object(entitlements[identifier]).get("product_identifier"))
        if product and (subscription := _object(subscriptions.get(product))):
            return product, identifier, subscription
        return None
    subscription = _object(subscriptions.get(identifier))
    if not subscription:
        return None
    entitlement = next(
        (
            key
            for key, value in entitlements.items()
            if _object(value).get("product_identifier") == identifier
        ),
        None,
    )
    return identifier, entitlement, subscription


def _renewing(subscription: Mapping[str, object]) -> bool:
    return not (
        subscription.get("unsubscribe_detected_at") or subscription.get("refunded_at")
    )


def _status(subscription: Mapping[str, object], now: float) -> SubscriptionStatus:
    if subscription.get("refunded_at"):
        return "canceled"
    expiry = effective_expiry(subscription)
    if expiry is None or expiry <= now * 1000:
        return "expired"
    if subscription.get("auto_resume_date"):
        return "paused"
    if subscription.get("billing_issues_detected_at"):
        return "past_due"
    return (
        "trialing"
        if (_text(subscription.get("period_type")) or "").lower() == "trial"
        else "active"
    )


def normalize_subscription(
    product_id: str, subscription: Mapping[str, object], *, now: float | None = None
) -> NormalizedSubscription:
    status = _status(subscription, time() if now is None else now)
    result: NormalizedSubscription = {
        "provider": "revenuecat",
        "productId": product_id,
        "subscriptionId": _store_transaction_id(subscription) or product_id,
        "status": status,
        "isActive": is_active_status(status),
        "willRenew": _renewing(subscription),
        "rawData": subscription,
    }
    if (start := _ms(subscription.get("purchase_date"))) is not None:
        result["currentPeriodStart"] = start
    if (end := effective_expiry(subscription)) is not None:
        result["currentPeriodEnd"] = end
    canceled = _ms(subscription.get("refunded_at")) or _ms(
        subscription.get("unsubscribe_detected_at")
    )
    if canceled is not None:
        result["canceledAt"] = canceled
    return result


def _event_status(
    event_type: str, normalized: str, event: Mapping[str, object], now: float
) -> SubscriptionStatus:
    if normalized == "refund":
        return "canceled"
    if event_type == "EXPIRATION":
        return "expired"
    if event_type == "SUBSCRIPTION_PAUSED":
        return "paused"
    if event_type == "BILLING_ISSUE":
        return "past_due"
    expiry = event.get("expiration_at_ms")
    if type(expiry) in (float, int) and expiry <= now * 1000:
        return "expired"
    return (
        "trialing"
        if (_text(event.get("period_type")) or "").upper() == "TRIAL"
        else "active"
    )


def parse_webhook_event(
    body: Mapping[str, object], *, now: float, allow_sandbox: bool
) -> WebhookEvent | None:
    """Normalize the event after the caller authenticates the raw request."""
    event = _object(body.get("event"))
    event_type = _text(event.get("type"))
    if event_type is None:
        return None
    if event_type == "TEST":
        return {"type": "test"}
    if (
        _text(event.get("environment")) or ""
    ).upper() == "SANDBOX" and not allow_sandbox:
        return None
    normalized = _EVENTS.get(event_type, event_type.lower())
    if event_type == "CANCELLATION":
        normalized = (
            "refund"
            if event.get("cancel_reason") == "CUSTOMER_SUPPORT"
            else "unsubscribed"
        )
    if event_type in _ACCOUNT_EVENTS:
        return {"type": normalized}
    status = _event_status(event_type, normalized, event, now)
    data: WebhookSubscription = {
        "status": status,
        "isActive": is_active_status(status),
        "autoRenews": event_type not in _NON_RENEWING,
    }
    if customer := _text(event.get("original_app_user_id")) or _text(
        event.get("app_user_id")
    ):
        data["customerId"] = customer
    if product := _text(event.get("product_id")):
        data["productId"] = product
    entitlements = event.get("entitlement_ids")
    if (
        isinstance(entitlements, list)
        and entitlements
        and (entitlement := _text(entitlements[0]))
    ):
        data["priceId"] = entitlement
    expiry = event.get("expiration_at_ms")
    if type(expiry) in (int, float) and (formatted := period_iso(expiry / 1000)):
        data["expiresAt"] = formatted
    return {"type": normalized, "subscription": data}


class RevenueCatPayments:
    provider_name = "revenuecat"
    verify_flow = "receipt"
    notification_flow = "webhook"
    secret_definitions = (
        SecretDefinition(
            "REVENUECAT_SECRET_API_KEY",
            "RevenueCat secret API key.",
            help_url="https://app.revenuecat.com/",
        ),
        SecretDefinition(
            "REVENUECAT_WEBHOOK_AUTHORIZATION",
            "RevenueCat webhook Authorization value.",
            required=False,
        ),
        SecretDefinition(
            "REVENUECAT_WEBHOOK_SIGNING_SECRET",
            "RevenueCat webhook signing secret.",
            required=False,
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        endpoint: str | None = None,
        webhook_authorization: str | None = None,
        webhook_signing_secret: str | None = None,
        allow_sandbox: bool | None = None,
        subscriber_id: SubscriberIdResolver | None = None,
        bonds: BondRegistry | None = None,
        clock: Callable[[], float] = time,
        timeout: float = 15,
    ) -> None:
        self._key = api_key
        self._endpoint = (
            endpoint
            or os.environ.get("REVENUECAT_BASE_URL")
            or "https://api.revenuecat.com/v1"
        ).rstrip("/")
        parts = urlsplit(self._endpoint)
        if (
            not parts.hostname
            or parts.username is not None
            or parts.query
            or parts.fragment
            or "\\" in self._endpoint
            or any(char.isspace() for char in self._endpoint)
            or (
                parts.scheme != "https"
                and not (
                    parts.scheme == "http"
                    and parts.hostname in {"127.0.0.1", "localhost", "::1"}
                )
            )
        ):
            raise ValueError(
                "RevenueCat requires an HTTPS endpoint or an HTTP loopback endpoint."
            )
        self._authorization = webhook_authorization
        self._signing_secret = webhook_signing_secret
        self._allow_sandbox = (
            allow_sandbox
            if allow_sandbox is not None
            else os.getenv("REVENUECAT_ALLOW_SANDBOX", "") == "true"
        )
        self._subscriber_id = subscriber_id
        self._bonds = bonds
        self._clock = clock
        self._http = PrivateEndpoint(timeout)

    def set_default_payment_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    def _secrets(self) -> Secrets:
        return Secrets(self._bonds if self._bonds is not None else BondRegistry())

    async def get_subscriber(self, app_user_id: str) -> Mapping[str, object] | None:
        if not app_user_id or app_user_id in {".", ".."}:
            return None
        secrets = self._secrets()
        key = self._key or await secrets.get("REVENUECAT_SECRET_API_KEY")
        if not key:
            raise secrets.config_not_configured_error(
                "REVENUECAT_SECRET_API_KEY", "RevenueCat payments"
            )
        try:
            response = await self._http.get(
                f"{self._endpoint}/subscribers/{quote(app_user_id, safe='')}",
                {
                    "Authorization": f"Bearer {key}",
                    "Accept": "application/json",
                },
            )
            if not response.is_success:
                return None
            return _object(_object(response.json()).get("subscriber")) or None
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            return None

    async def verify_receipt_for_user(
        self, user_id: str, receipt: str, product_id: str
    ) -> VerifiedSubscription | None:
        expected = (
            await self._subscriber_id(user_id)
            if self._subscriber_id is not None
            else user_id
        )
        if not expected or receipt != expected:
            return None
        verified = await self.verify_receipt(expected, product_id)
        if verified:
            verified["data"] = {**_object(verified.get("data")), "userId": user_id}
        return verified

    async def verify_receipt(
        self, receipt: str, product_id: str
    ) -> VerifiedSubscription | None:
        """Look up a subscriber ID that the calling application has already authorized."""
        subscriber = await self.get_subscriber(receipt)
        if not subscriber or not (match := _subscription_for(subscriber, product_id)):
            return None
        product, entitlement, subscription = match
        if subscription.get("is_sandbox") is True and not self._allow_sandbox:
            return None
        expiry = effective_expiry(subscription)
        if (
            expiry is None
            or expiry <= self._clock() * 1000
            or subscription.get("refunded_at")
        ):
            return None
        result: VerifiedSubscription = {
            "productId": product,
            "autoRenews": _renewing(subscription),
            "data": {
                "customerId": _text(subscriber.get("original_app_user_id")) or receipt,
                "appUserId": receipt,
                "entitlementId": entitlement,
                "subscription": subscription,
            },
        }
        if entitlement:
            result["priceId"] = entitlement
        if transaction := _store_transaction_id(subscription):
            result["transactionId"] = transaction
        if iso := period_iso(expiry / 1000):
            result["expiresAt"] = iso
        return result

    async def handle_webhook_event(self, request: Request) -> WebhookEvent | None:
        secrets = self._secrets()
        authorization = self._authorization or await secrets.get(
            "REVENUECAT_WEBHOOK_AUTHORIZATION"
        )
        secret = self._signing_secret or await secrets.get(
            "REVENUECAT_WEBHOOK_SIGNING_SECRET"
        )
        if not authorization and not secret:
            return None
        if authorization and not hmac.compare_digest(
            authorization.encode(), request.headers.get("authorization", "").encode()
        ):
            return None
        now = self._clock()
        raw_body = await request.body()
        if secret and not _verify_signature(
            raw_body, request.headers.get(SIGNATURE_HEADER, ""), secret, now
        ):
            return None
        try:
            body = _object(json.loads(raw_body))
        except (ValueError, RecursionError):
            return None
        return parse_webhook_event(body, now=now, allow_sandbox=self._allow_sandbox)

    async def close(self) -> None:
        await self._http.close()
