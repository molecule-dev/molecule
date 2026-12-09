"""PayPal subscriptions, approved orders, and remote webhook verification."""

import asyncio
import logging
import os
import re
from base64 import b64encode
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from hashlib import sha256
from time import time
from urllib.parse import urlsplit

import httpx
from fastapi import Request

from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.http import ApiError
from molecule_api.payments import (
    PaymentRecordService,
    SubscriptionPeriod,
    SubscriptionStatus,
    SubscriptionUpdateResult,
    VerifiedSubscription,
    WebhookEvent,
    WebhookSubscription,
    resolve_checkout_redirect_urls,
)
from molecule_api.secrets import SecretDefinition, Secrets

SANDBOX_BASE_URL = "https://api-m.sandbox.paypal.com"
_SETUP = "https://developer.paypal.com/dashboard/applications/sandbox"
_ID = re.compile(r"[A-Za-z0-9_-]{1,255}", re.ASCII)
_log = logging.getLogger(__name__)
_EVENT_TYPES = {
    "BILLING.SUBSCRIPTION.CREATED": "created",
    "BILLING.SUBSCRIPTION.ACTIVATED": "created",
    "BILLING.SUBSCRIPTION.UPDATED": "renewed",
    "BILLING.SUBSCRIPTION.RE-ACTIVATED": "renewed",
    "BILLING.SUBSCRIPTION.CANCELLED": "canceled",
    "BILLING.SUBSCRIPTION.SUSPENDED": "paused",
    "BILLING.SUBSCRIPTION.EXPIRED": "expired",
    "PAYMENT.SALE.COMPLETED": "renewed",
    "PAYMENT.SALE.REFUNDED": "refund",
    "PAYMENT.SALE.REVERSED": "refund",
}
_STATUSES: Mapping[str, SubscriptionStatus] = {
    "APPROVAL_PENDING": "pending",
    "APPROVED": "pending",
    "ACTIVE": "active",
    "SUSPENDED": "past_due",
    "CANCELLED": "canceled",
    "EXPIRED": "expired",
}
_TRANSMISSION_HEADERS = {
    "transmission_id": "paypal-transmission-id",
    "transmission_time": "paypal-transmission-time",
    "transmission_sig": "paypal-transmission-sig",
    "cert_url": "paypal-cert-url",
    "auth_algo": "paypal-auth-algo",
}


class PayPalApiError(RuntimeError):
    """The remote status is available without serializing response data or URLs."""

    def __init__(self, status: int | None = None) -> None:
        super().__init__(
            f"PayPal returned HTTP {status}."
            if status
            else "PayPal returned an invalid response or was unreachable."
        )
        self.status = status


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _identifier(value: object) -> str | None:
    return value if isinstance(value, str) and _ID.fullmatch(value) else None


def _first(value: object) -> Mapping[str, object]:
    return _object(value[0]) if isinstance(value, list) and value else {}


def _time(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
        return parsed.astimezone(UTC) if parsed.tzinfo else None
    except ValueError:
        return None


def _period_end(subscription: Mapping[str, object]) -> datetime | None:
    return _time(_object(subscription.get("billing_info")).get("next_billing_time"))


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _approval(value: Mapping[str, object]) -> str | None:
    links = value.get("links")
    if not isinstance(links, list):
        return None
    for entry in links:
        link = _object(entry)
        if link.get("rel") in ("approve", "payer-action") and (
            url := _text(link.get("href"))
        ):
            parts = urlsplit(url)
            if parts.scheme == "https" and parts.hostname and parts.username is None:
                return url
    return None


class PayPalPayments:
    """PayPal's sandbox is the default endpoint for this named payment bond."""

    provider_name = "paypal"
    verify_flow = "subscription"
    notification_flow = "webhook"
    cancel_immediately = True
    secret_definitions = (
        SecretDefinition(
            "PAYPAL_CLIENT_ID", "PayPal REST app client ID.", help_url=_SETUP
        ),
        SecretDefinition(
            "PAYPAL_CLIENT_SECRET", "PayPal REST app secret.", help_url=_SETUP
        ),
        SecretDefinition(
            "PAYPAL_WEBHOOK_ID", "PayPal webhook ID.", help_url=_SETUP, required=False
        ),
    )

    def __init__(
        self,
        *,
        client_id: str | None = None,
        client_secret: str | None = None,
        webhook_id: str | None = None,
        endpoint: str | None = None,
        bonds: BondRegistry | None = None,
        clock: Callable[[], float] = time,
        timeout: float = 15,
    ) -> None:
        self._id, self._secret, self._webhook_id = client_id, client_secret, webhook_id
        self._endpoint = (
            endpoint or os.environ.get("PAYPAL_BASE_URL") or SANDBOX_BASE_URL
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
                "PayPal requires an HTTPS endpoint or an HTTP loopback endpoint."
            )
        self._bonds = bonds
        self._clock = clock
        self._http = PrivateEndpoint(timeout)
        self._token: str | None = None
        self._expires_at = 0.0
        self._token_identity: bytes | None = None
        self._token_lock = asyncio.Lock()

    def set_default_payment_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    async def _configured(self, key: str, explicit: str | None) -> str:
        secrets = Secrets(self._bonds if self._bonds is not None else BondRegistry())
        result = explicit or await secrets.get(key)
        if not result:
            raise secrets.config_not_configured_error(key, "PayPal payments")
        return result

    @staticmethod
    def _response(response: httpx.Response) -> Mapping[str, object]:
        if not response.is_success:
            raise PayPalApiError(response.status_code)
        if response.status_code == 204:
            return {}
        parsed = response.json()
        if not isinstance(parsed, Mapping):
            raise PayPalApiError()
        return parsed

    async def get_access_token(self) -> str:
        async with self._token_lock:
            client_id = await self._configured("PAYPAL_CLIENT_ID", self._id)
            secret = await self._configured("PAYPAL_CLIENT_SECRET", self._secret)
            credentials = f"{client_id}:{secret}".encode()
            identity = sha256(credentials).digest()
            if (
                self._token
                and identity == self._token_identity
                and self._expires_at > self._clock()
            ):
                return self._token
            basic = b64encode(credentials).decode()
            try:
                response = await self._http.post(
                    self._endpoint + "/v1/oauth2/token",
                    b"grant_type=client_credentials",
                    {
                        "Authorization": "Basic " + basic,
                        "Content-Type": "application/x-www-form-urlencoded",
                        "Accept": "application/json",
                    },
                )
                result = self._response(response)
                token, lifetime = (
                    _text(result.get("access_token")),
                    result.get("expires_in"),
                )
                if not token:
                    raise PayPalApiError()
                self._token = token
                self._token_identity = identity
                duration = lifetime if type(lifetime) is int else 300
                self._expires_at = self._clock() + max(0, duration - 30)
                return token
            except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
                raise PayPalApiError() from None

    async def _request(
        self,
        path: str,
        payload: Mapping[str, object] | None = None,
        *,
        idempotency: str | None = None,
    ) -> Mapping[str, object]:
        token = await self.get_access_token()
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        if idempotency:
            headers["PayPal-Request-Id"] = idempotency
        try:
            url = self._endpoint + path
            if payload is None:
                response = await self._http.get(url, headers)
            else:
                response = await self._http.post(url, encode_payload(payload), headers)
            if response.status_code == 401:
                async with self._token_lock:
                    if self._token == token:
                        self._expires_at = 0
            return self._response(response)
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            raise PayPalApiError() from None

    async def _parent_product(self, plan_id: str) -> str:
        try:
            plan = await self._request(f"/v1/billing/plans/{plan_id}")
            return _text(plan.get("product_id")) or plan_id
        except PayPalApiError:
            return plan_id

    async def _payment_data(self, user_id: str) -> Mapping[str, object]:
        records = self._bonds.get("paymentRecords") if self._bonds is not None else None
        payment = (
            await records.find_by_user_id(user_id, self.provider_name)
            if isinstance(records, PaymentRecordService)
            else None
        )
        return _object(payment.get("data") if payment else None)

    async def verify_subscription(
        self, subscription_id: str
    ) -> VerifiedSubscription | None:
        return await self._verify(subscription_id, None)

    async def verify_subscription_for_user(
        self, user_id: str, subscription_id: str
    ) -> VerifiedSubscription | None:
        return await self._verify(subscription_id, user_id)

    async def _verify(
        self, subscription_id: str, expected_owner: str | None
    ) -> VerifiedSubscription | None:
        if not _identifier(subscription_id):
            return None
        try:
            if subscription_id.startswith("I-"):
                return await self._verify_recurring(subscription_id, expected_owner)
            return await self._verify_order(subscription_id, expected_owner)
        except PayPalApiError:
            return None

    async def _verify_recurring(
        self, subscription_id: str, expected_owner: str | None
    ) -> VerifiedSubscription | None:
        subscription = await self._request(
            f"/v1/billing/subscriptions/{subscription_id}"
        )
        if (
            subscription.get("status") != "ACTIVE"
            or subscription.get("id") != subscription_id
        ):
            return None
        owner = _text(subscription.get("custom_id"))
        if owner and expected_owner and owner != expected_owner:
            return None
        plan = _identifier(subscription.get("plan_id"))
        expiry = _period_end(subscription)
        if not plan or (expiry and expiry.timestamp() <= self._clock()):
            return None
        data: dict[str, object] = {
            "planId": plan,
            "subscriptionId": subscription_id,
            "viaCheckoutSession": True,
        }
        if customer := _text(_object(subscription.get("subscriber")).get("payer_id")):
            data["customerId"] = customer
        if owner:
            data["userId"] = owner
        verified: VerifiedSubscription = {
            "productId": await self._parent_product(plan),
            "priceId": plan,
            "transactionId": subscription_id,
            "autoRenews": True,
            "data": data,
        }
        if expiry:
            verified["expiresAt"] = _iso(expiry)
        return verified

    async def _verify_order(
        self, order_id: str, expected_owner: str | None
    ) -> VerifiedSubscription | None:
        url = f"/v2/checkout/orders/{order_id}"
        order = await self._request(url)
        if order.get("id") != order_id:
            return None
        unit = _first(order.get("purchase_units"))
        owner = _text(unit.get("custom_id"))
        if expected_owner and owner != expected_owner:
            return None
        if order.get("status") == "APPROVED":
            order = await self._request(
                f"{url}/capture", {}, idempotency=self._idempotency("capture", order_id)
            )
            unit = _first(order.get("purchase_units")) or unit
            captured_owner = _text(unit.get("custom_id"))
            if captured_owner and owner and captured_owner != owner:
                return None
        if order.get("status") != "COMPLETED" or order.get("id") != order_id:
            return None
        product = _text(unit.get("reference_id")) or _text(unit.get("custom_id"))
        if not product:
            return None
        capture = _first(_object(unit.get("payments")).get("captures"))
        if capture and capture.get("status") not in (None, "COMPLETED"):
            return None
        data: dict[str, object] = {"orderId": order_id, "viaCheckoutSession": True}
        if owner:
            data["userId"] = owner
        if customer := _text(_object(order.get("payer")).get("payer_id")):
            data["customerId"] = customer
        return {
            "productId": product,
            "transactionId": _identifier(capture.get("id")) or order_id,
            "autoRenews": False,
            "data": data,
        }

    @staticmethod
    def _idempotency(*parts: str) -> str:
        return sha256(":".join(parts).encode()).hexdigest()[:36]

    async def update_subscription(
        self,
        user_id: str,
        new_product_id: str,
        *,
        previous_product_id: str | None = None,
        quantity: int = 1,
    ) -> SubscriptionUpdateResult:
        del previous_product_id
        plan = _identifier(new_product_id)
        if not plan:
            return {"updated": False}
        try:
            current = _identifier(
                (await self._payment_data(user_id)).get("subscriptionId")
            )
            if current:
                result = await self._request(
                    f"/v1/billing/subscriptions/{current}/revise", {"plan_id": plan}
                )
                if url := _approval(result):
                    return {"updated": False, "checkoutUrl": url}
                if result.get("status") != "ACTIVE" or result.get("plan_id") != plan:
                    return {"updated": False}
                period: SubscriptionPeriod = {"autoRenews": True}
                if expiry := _period_end(result):
                    period["expiresAt"] = _iso(expiry)
                return {"updated": True, "subscription": period}
            redirects = resolve_checkout_redirect_urls(self.provider_name)
            if redirects.using_fallback_origin:
                _log.warning(
                    "Set APP_ORIGIN to configure the PayPal checkout return location."
                )
            window = str(int(self._clock()) // 300)
            result = await self._request(
                "/v1/billing/subscriptions",
                {
                    "plan_id": plan,
                    "custom_id": user_id,
                    "application_context": {
                        "return_url": redirects.success_url,
                        "cancel_url": redirects.cancel_url,
                        "user_action": "SUBSCRIBE_NOW",
                    },
                    **({"quantity": str(quantity)} if quantity > 1 else {}),
                },
                idempotency=self._idempotency(
                    "checkout", user_id, plan, str(quantity), window
                ),
            )
            if _identifier(result.get("id")) and (url := _approval(result)):
                return {"updated": False, "checkoutUrl": url}
            return {"updated": False}
        except PayPalApiError:
            return {"updated": False}

    async def cancel_subscription(self, user_id: str) -> bool:
        try:
            subscription = _identifier(
                (await self._payment_data(user_id)).get("subscriptionId")
            )
            if not subscription:
                return False
            await self._request(
                f"/v1/billing/subscriptions/{subscription}/cancel",
                {"reason": "Canceled by the subscriber"},
            )
            return True
        except PayPalApiError:
            return False

    async def _webhook_subscription(
        self, data: Mapping[str, object]
    ) -> WebhookSubscription:
        status = _STATUSES.get(_text(data.get("status")) or "", "unknown")
        result: WebhookSubscription = {
            "status": status,
            "isActive": status == "active",
            "autoRenews": status == "active",
        }
        if (
            customer := _text(_object(data.get("subscriber")).get("payer_id"))
        ) is not None:
            result["customerId"] = customer
        if (transaction := _identifier(data.get("id"))) is not None:
            result["transactionId"] = transaction
        if (plan := _identifier(data.get("plan_id"))) is not None:
            result["priceId"] = plan
            result["productId"] = await self._parent_product(plan)
        if expiry := _period_end(data):
            result["expiresAt"] = _iso(expiry)
        return result

    async def handle_webhook_event(self, request: Request) -> WebhookEvent | None:
        transmission = {
            key: request.headers.get(header, "")
            for key, header in _TRANSMISSION_HEADERS.items()
        }
        if not all(transmission.values()):
            return None
        cert = urlsplit(transmission["cert_url"])
        if (
            cert.scheme != "https"
            or not cert.hostname
            or not cert.hostname.endswith(".paypal.com")
            or cert.username is not None
        ):
            return None
        try:
            body = _object(await request.json())
            event_type = _text(body.get("event_type"))
            if not event_type:
                return None
            webhook_id = await self._configured("PAYPAL_WEBHOOK_ID", self._webhook_id)
            verify = await self._request(
                "/v1/notifications/verify-webhook-signature",
                {**transmission, "webhook_id": webhook_id, "webhook_event": body},
            )
            if verify.get("verification_status") != "SUCCESS":
                return None
            resource = _object(body.get("resource"))
            normalized = _EVENT_TYPES.get(event_type, event_type)
            if event_type.startswith("BILLING.SUBSCRIPTION."):
                return {
                    "type": normalized,
                    "subscription": await self._webhook_subscription(resource),
                }
            if event_type.startswith("PAYMENT.SALE.") and (
                subscription := _identifier(resource.get("billing_agreement_id"))
            ):
                try:
                    current = await self._request(
                        f"/v1/billing/subscriptions/{subscription}"
                    )
                    return {
                        "type": normalized,
                        "subscription": await self._webhook_subscription(current),
                    }
                except PayPalApiError:
                    return {"type": normalized}
            return {"type": normalized}
        except (ApiError, PayPalApiError, ValueError, RecursionError):
            return None

    async def close(self) -> None:
        await self._http.close()
