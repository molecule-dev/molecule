"""Google Play purchase verification and server-to-server notification handling."""

import asyncio
import json
import os
from base64 import b64decode
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from hashlib import sha256
from time import time
from urllib.parse import quote, urlencode, urlsplit

import httpx
import jwt

from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.http import ApiError
from molecule_api.payments import (
    NormalizedSubscription,
    ParsedNotification,
    SubscriptionStatus,
    VerifiedSubscription,
)
from molecule_api.secrets import SecretDefinition, Secrets

_SCOPE = "https://www.googleapis.com/auth/androidpublisher"
_TOKEN_URL = "https://oauth2.googleapis.com/token"
_PUBLISHER_URL = "https://androidpublisher.googleapis.com/androidpublisher/v3"
_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer"
_ENTITLED_STATES = {
    "SUBSCRIPTION_STATE_ACTIVE",
    "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
    "SUBSCRIPTION_STATE_CANCELED",
}
_SUBSCRIPTION_STATUSES: dict[str, SubscriptionStatus] = {
    "SUBSCRIPTION_STATE_PENDING": "pending",
    "SUBSCRIPTION_STATE_ACTIVE": "active",
    "SUBSCRIPTION_STATE_PAUSED": "paused",
    "SUBSCRIPTION_STATE_IN_GRACE_PERIOD": "active",
    "SUBSCRIPTION_STATE_ON_HOLD": "past_due",
    "SUBSCRIPTION_STATE_CANCELED": "canceled",
    "SUBSCRIPTION_STATE_EXPIRED": "expired",
}
_SUBSCRIPTION_NOTIFICATIONS = {
    1: "renewed",
    2: "renewed",
    3: "unsubscribed",
    4: "renewed",
    5: "on_hold",
    6: "grace_period",
    7: "renewed",
    8: "price_change",
    9: "deferred",
    10: "paused",
    11: "paused",
    12: "revoked",
    13: "expired",
}


class GooglePlayError(RuntimeError):
    """Safe failure from the Play Publisher or service-account token endpoint."""


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _endpoint(value: str) -> str:
    normalized = value.rstrip("/")
    parts = urlsplit(normalized)
    if (
        not parts.hostname
        or parts.username is not None
        or parts.query
        or parts.fragment
        or "\\" in normalized
        or any(char.isspace() for char in normalized)
        or (
            parts.scheme != "https"
            and not (
                parts.scheme == "http"
                and parts.hostname in {"127.0.0.1", "localhost", "::1"}
            )
        )
    ):
        raise ValueError(
            "Google Play requires an HTTPS endpoint or an HTTP loopback endpoint."
        )
    return normalized


def _path(value: str) -> str:
    if not value or value in {".", ".."}:
        raise GooglePlayError("A Play resource identifier is required.")
    return quote(value, safe="")


def _line_item(
    subscription: Mapping[str, object], product: str
) -> Mapping[str, object]:
    value = subscription.get("lineItems")
    if isinstance(value, list):
        for item in value:
            details = _object(item)
            if details.get("productId") == product:
                return details
    return {}


def _date(raw: object) -> datetime | None:
    if not (value := _text(raw)):
        return None
    try:
        date = datetime.fromisoformat(value)
        return date.astimezone(UTC) if date.tzinfo else None
    except ValueError:
        return None


def is_subscription_active(subscription: Mapping[str, object] | None) -> bool:
    """Return whether Publisher reports an active or grace-period subscription."""
    state = _text(_object(subscription).get("subscriptionState")) or ""
    return _SUBSCRIPTION_STATUSES.get(state) == "active"


def normalize_subscription(
    subscription: Mapping[str, object], product_id: str
) -> NormalizedSubscription:
    """Normalize Publisher dates, order ID, and renewal state for one product."""
    item = _line_item(subscription, product_id)
    cancellation = _object(subscription.get("canceledStateContext"))
    initiated = _object(cancellation.get("userInitiatedCancellation"))
    state = _text(subscription.get("subscriptionState")) or ""
    result: NormalizedSubscription = {
        "provider": "google",
        "subscriptionId": _text(item.get("latestSuccessfulOrderId")) or "",
        "productId": product_id,
        "status": _SUBSCRIPTION_STATUSES.get(state, "unknown"),
        "isActive": is_subscription_active(subscription),
        "willRenew": _object(item.get("autoRenewingPlan")).get("autoRenewEnabled")
        is True,
        "rawData": subscription,
    }
    if start := _date(subscription.get("startTime")):
        result["currentPeriodStart"] = int(start.timestamp() * 1000)
    if expiry := _date(item.get("expiryTime")):
        result["currentPeriodEnd"] = int(expiry.timestamp() * 1000)
    if canceled := _date(initiated.get("cancelTime")):
        result["canceledAt"] = int(canceled.timestamp() * 1000)
    return result


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _owner_key(receipt: str) -> str:
    return sha256(receipt.encode()).hexdigest()


class GooglePlayPayments:
    """Use an application-scoped Android Publisher service account."""

    provider_name = "google"
    verify_flow = "receipt"
    notification_flow = "server-notification"
    secret_definitions = (
        SecretDefinition(
            "GOOGLE_API_SERVICE_KEY_OBJECT",
            "Google Android Publisher service account key JSON.",
            help_url="https://console.cloud.google.com/iam-admin/serviceaccounts",
        ),
        SecretDefinition(
            "GOOGLE_PLAY_PACKAGE_NAME",
            "The Android application package ID published on Google Play.",
        ),
    )

    def __init__(
        self,
        *,
        service_key: str | None = None,
        package_name: str | None = None,
        token_url: str | None = None,
        publisher_url: str | None = None,
        bonds: BondRegistry | None = None,
        clock: Callable[[], float] = time,
        timeout: float = 15,
    ) -> None:
        self._service_key = service_key
        self._package = package_name
        self._token_url = _endpoint(
            token_url or os.getenv("GOOGLE_PLAY_TOKEN_URL") or _TOKEN_URL
        )
        self._publisher = _endpoint(
            publisher_url or os.getenv("GOOGLE_PLAY_API_BASE_URL") or _PUBLISHER_URL
        )
        self._bonds = bonds
        self._clock = clock
        self._http = PrivateEndpoint(timeout)
        self._token: str | None = None
        self._token_deadline = 0.0
        self._identity: bytes | None = None
        self._lock = asyncio.Lock()

    def set_default_payment_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    async def _configured(self, key: str, explicit: str | None) -> str:
        secrets = Secrets(self._bonds if self._bonds is not None else BondRegistry())
        result = explicit or await secrets.get(key)
        if not result:
            raise secrets.config_not_configured_error(key, "Google Play payments")
        return result

    async def _access_token(self) -> str:
        async with self._lock:
            raw = await self._configured(
                "GOOGLE_API_SERVICE_KEY_OBJECT", self._service_key
            )
            fingerprint = sha256(raw.encode()).digest()
            if (
                self._token
                and self._identity == fingerprint
                and self._token_deadline > self._clock()
            ):
                return self._token
            try:
                credentials = _object(json.loads(raw))
                email, private_key = (
                    _text(credentials.get("client_email")),
                    _text(credentials.get("private_key")),
                )
                if not email or not private_key:
                    raise GooglePlayError(
                        "Google Play service account credentials are invalid."
                    )
                now = int(self._clock())
                assertion = jwt.encode(
                    {
                        "iss": email,
                        "scope": _SCOPE,
                        "aud": self._token_url,
                        "iat": now,
                        "exp": now + 3600,
                    },
                    private_key,
                    algorithm="RS256",
                )
            except (ValueError, TypeError, jwt.PyJWTError):
                raise GooglePlayError(
                    "Google Play service account credentials are invalid."
                ) from None
            try:
                data = urlencode(
                    {"grant_type": _GRANT, "assertion": assertion}
                ).encode()
                response = await self._http.post(
                    self._token_url,
                    data,
                    {
                        "Content-Type": "application/x-www-form-urlencoded",
                        "Accept": "application/json",
                    },
                )
                token_info = _object(response.json()) if response.is_success else {}
                token = _text(token_info.get("access_token"))
                if not token:
                    raise GooglePlayError(
                        "Google Play service account authentication failed."
                    )
                lifetime = token_info.get("expires_in")
                duration = lifetime if type(lifetime) is int else 300
                self._identity, self._token = fingerprint, token
                self._token_deadline = self._clock() + max(0, duration - 30)
                return token
            except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
                raise GooglePlayError(
                    "Google Play service account authentication failed."
                ) from None

    async def _request(
        self, path: str, *, acknowledge: bool = False
    ) -> Mapping[str, object]:
        package = await self._configured("GOOGLE_PLAY_PACKAGE_NAME", self._package)
        token = await self._access_token()
        url = f"{self._publisher}/applications/{_path(package)}/purchases/{path}"
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            if acknowledge:
                response = await self._http.post(url, b"{}", headers)
            else:
                response = await self._http.get(url, headers)
            if response.status_code == 401:
                async with self._lock:
                    if self._token == token:
                        self._token_deadline = 0
            if not response.is_success:
                raise GooglePlayError(
                    f"Android Publisher returned HTTP {response.status_code}."
                )
            return _object(response.json()) if response.content else {}
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            raise GooglePlayError("Android Publisher request failed.") from None

    async def verify_subscription(
        self, product_id: str | None = None, purchase_token: str | None = None
    ) -> Mapping[str, object]:
        """Fetch a purchase using its token, with an optional leading product ID."""
        token = purchase_token if purchase_token is not None else product_id or ""
        return await self._request(f"subscriptionsv2/tokens/{_path(token)}")

    async def verify_product(
        self, product_id: str, purchase_token: str
    ) -> Mapping[str, object]:
        return await self._request(
            f"products/{_path(product_id)}/tokens/{_path(purchase_token)}"
        )

    async def acknowledge_subscription(
        self, product_id: str, purchase_token: str
    ) -> None:
        await self._request(
            f"subscriptions/{_path(product_id)}/tokens/{_path(purchase_token)}:acknowledge",
            acknowledge=True,
        )

    async def acknowledge_product(self, product_id: str, purchase_token: str) -> None:
        await self._request(
            f"products/{_path(product_id)}/tokens/{_path(purchase_token)}:acknowledge",
            acknowledge=True,
        )

    async def verify_purchase(
        self, receipt: str, product_id: str
    ) -> VerifiedSubscription | None:
        try:
            subscription = await self.verify_subscription(product_id, receipt)
            item = _line_item(subscription, product_id)
            expiry = _date(item.get("expiryTime"))
            state = _text(subscription.get("subscriptionState"))
            order_id = _text(item.get("latestSuccessfulOrderId")) or _text(
                subscription.get("latestOrderId")
            )
            if (
                state not in _ENTITLED_STATES
                or not expiry
                or expiry.timestamp() <= self._clock()
                or not order_id
            ):
                return None
            if (
                subscription.get("acknowledgementState")
                != "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED"
            ):
                try:
                    await self.acknowledge_subscription(product_id, receipt)
                except GooglePlayError:
                    pass
            return {
                "productId": product_id,
                "transactionId": order_id,
                "expiresAt": _iso(expiry),
                "autoRenews": _object(item.get("autoRenewingPlan")).get(
                    "autoRenewEnabled"
                )
                is True,
                "data": {"customerId": _owner_key(receipt), "subscriptionState": state},
            }
        except GooglePlayError:
            return None

    async def parse_notification(self, payload: object) -> ParsedNotification | None:
        try:
            data = _object(_object(payload).get("message")).get("data")
            message = (
                _object(json.loads(b64decode(data, validate=True)))
                if isinstance(data, str)
                else _object(data)
            )
            if not message or "testNotification" in message:
                return None
            package = await self._configured("GOOGLE_PLAY_PACKAGE_NAME", self._package)
            if (
                provided_package := message.get("packageName")
            ) is not None and provided_package != package:
                return None
            if notification := _object(message.get("voidedPurchaseNotification")):
                if (order_id := _text(notification.get("orderId"))) and _text(
                    notification.get("purchaseToken")
                ):
                    return {"type": "refund", "transactionId": order_id}
                return None
            if notification := _object(message.get("oneTimeProductNotification")):
                return await self._one_time_notification(notification)
            return await self._subscription_notification(
                _object(message.get("subscriptionNotification"))
            )
        except (ApiError, GooglePlayError, ValueError, RecursionError):
            return None

    async def _one_time_notification(
        self, event: Mapping[str, object]
    ) -> ParsedNotification | None:
        token, product, event_type = (
            _text(event.get("purchaseToken")),
            _text(event.get("sku")),
            event.get("notificationType"),
        )
        if (
            not token
            or not product
            or type(event_type) is not int
            or event_type not in {1, 2}
        ):
            return None
        purchase = await self.verify_product(product, token)
        order_id = _text(purchase.get("orderId"))
        if not order_id or purchase.get("purchaseState") != (
            0 if event_type == 1 else 1
        ):
            return None
        if event_type == 1 and purchase.get("acknowledgementState") != 1:
            try:
                await self.acknowledge_product(product, token)
            except GooglePlayError:
                pass
        return {
            "type": "purchased" if event_type == 1 else "canceled",
            "transactionId": order_id,
            "productId": product,
        }

    async def _subscription_notification(
        self, event: Mapping[str, object]
    ) -> ParsedNotification | None:
        token, product, event_type = (
            _text(event.get("purchaseToken")),
            _text(event.get("subscriptionId")),
            event.get("notificationType"),
        )
        if (
            not token
            or not product
            or type(event_type) is not int
            or event_type not in _SUBSCRIPTION_NOTIFICATIONS
        ):
            return None
        subscription = await self.verify_subscription(product, token)
        item = _line_item(subscription, product)
        order_id = _text(item.get("latestSuccessfulOrderId")) or _text(
            subscription.get("latestOrderId")
        )
        if not item or not order_id:
            return None
        action = _SUBSCRIPTION_NOTIFICATIONS[event_type]
        state = _text(subscription.get("subscriptionState"))
        expiry = _date(item.get("expiryTime"))
        entitled = (
            state in _ENTITLED_STATES
            and expiry is not None
            and expiry.timestamp() > self._clock()
        )
        if action in {"revoked", "expired"}:
            if entitled:
                return None
        elif not entitled:
            return None
        result: ParsedNotification = {
            "type": action,
            "transactionId": order_id,
            "customerId": _owner_key(token),
            "productId": product,
            "autoRenews": _object(item.get("autoRenewingPlan")).get("autoRenewEnabled")
            is True,
        }
        if expiry is not None:
            result["expiresAt"] = _iso(expiry)
        return result

    async def close(self) -> None:
        await self._http.close()
