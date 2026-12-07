"""Stripe checkout, subscription, card, and portal operations over its public API."""

import logging
import os
import re
from collections.abc import Callable, Mapping
from datetime import datetime
from hashlib import sha256
from math import floor
from time import time
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import Request

from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.bonds.stripe_webhooks import (
    SIGNATURE_HEADER,
    normalize_subscription_event,
    read_signed_event,
)
from molecule_api.http import ApiError
from molecule_api.payments import (
    CreateSetupIntentParams,
    PaymentRecordService,
    ProviderPaymentMethod,
    SetupIntentResult,
    SubscriptionPeriod,
    SubscriptionUpdateResult,
    VerifiedSubscription,
    WebhookEvent,
    WebhookSubscription,
    is_active_status,
    resolve_billing_portal_return_url,
    resolve_checkout_redirect_urls,
)
from molecule_api.secrets import SecretDefinition, Secrets

_log = logging.getLogger(__name__)
_ID = re.compile(r"[A-Za-z0-9_-]{1,255}", re.ASCII)


class StripePaymentError(RuntimeError):
    """A payment operation failed without exposing provider response details."""


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _identifier(value: object) -> str | None:
    value = value.get("id") if isinstance(value, Mapping) else value
    return value if isinstance(value, str) and _ID.fullmatch(value) else None


def _subscription_item(value: Mapping[str, object]) -> Mapping[str, object]:
    items = _object(value.get("items")).get("data")
    return _object(items[0]) if isinstance(items, list) and items else {}


def _webhook_subscription(value: Mapping[str, object]) -> WebhookSubscription:
    return normalize_subscription_event(
        {
            "type": "customer.subscription.updated",
            "data": {"object": value},
        }
    ).get("subscription", {})


class StripePayments:
    """The named Stripe payment bond with application-scoped customer records."""

    provider_name = "stripe"
    verify_flow = "subscription"
    notification_flow = "webhook"
    secret_definitions = (
        SecretDefinition(
            "STRIPE_SECRET_KEY",
            "Stripe secret API key.",
            help_url="https://dashboard.stripe.com/apikeys",
        ),
        SecretDefinition(
            "STRIPE_WEBHOOK_SECRET",
            "Stripe endpoint signing secret.",
            help_url="https://dashboard.stripe.com/webhooks",
        ),
    )

    def __init__(
        self,
        *,
        secret_key: str | None = None,
        webhook_secret: str | None = None,
        endpoint: str | None = None,
        bonds: BondRegistry | None = None,
        timeout: float = 15,
        clock: Callable[[], float] = time,
    ) -> None:
        self._key = secret_key
        self._webhook_secret = webhook_secret
        self._endpoint = (
            endpoint or os.getenv("STRIPE_API_URL") or "https://api.stripe.com/v1"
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
                    and parts.hostname in {"localhost", "127.0.0.1", "::1"}
                )
            )
        ):
            raise ValueError(
                "Stripe requires an HTTPS endpoint or an HTTP loopback endpoint."
            )
        self._bonds = bonds
        self._http = PrivateEndpoint(timeout)
        self._clock = clock

    def set_default_payment_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    async def _secret(self, key: str, explicit: str | None) -> str:
        if explicit:
            return explicit
        secrets = Secrets(self._bonds if self._bonds is not None else BondRegistry())
        resolved = await secrets.get(key)
        if not resolved:
            raise secrets.config_not_configured_error(key, "Stripe payments")
        return resolved

    async def _request(
        self,
        path: str,
        form: Mapping[str, str | int] | None = None,
        *,
        idempotency_key: str | None = None,
    ) -> Mapping[str, object]:
        key = await self._secret("STRIPE_SECRET_KEY", self._key)
        headers = {"Authorization": f"Bearer {key}", "Accept": "application/json"}
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        try:
            url = self._endpoint + path
            if form is None:
                response = await self._http.get(url, headers)
            else:
                headers["Content-Type"] = "application/x-www-form-urlencoded"
                response = await self._http.post(url, urlencode(form).encode(), headers)
            if not response.is_success:
                raise StripePaymentError(
                    f"Stripe returned HTTP {response.status_code}."
                )
            result = response.json()
            if not isinstance(result, Mapping):
                raise StripePaymentError("Stripe returned an invalid payment response.")
            return result
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            raise StripePaymentError("Stripe payment request failed.") from None

    def _records(self) -> PaymentRecordService | None:
        records = self._bonds.get("paymentRecords") if self._bonds is not None else None
        return records if isinstance(records, PaymentRecordService) else None

    async def _payment_data(self, user_id: str) -> Mapping[str, object]:
        records = self._records()
        if records is None:
            return {}
        row = await records.find_by_user_id(user_id, self.provider_name)
        return _object(row.get("data") if row else None)

    async def verify_subscription(
        self, subscription_id: str
    ) -> VerifiedSubscription | None:
        identifier = _identifier(subscription_id)
        if not identifier or not identifier.startswith(("cs_", "sub_")):
            return None
        through_checkout = identifier.startswith("cs_")
        owner = None
        try:
            if through_checkout:
                checkout = await self._request(f"/checkout/sessions/{identifier}")
                if checkout.get("status") not in (None, "complete") or checkout.get(
                    "mode"
                ) not in (None, "subscription"):
                    return None
                owner = _text(checkout.get("client_reference_id")) or _text(
                    _object(checkout.get("metadata")).get("userId")
                )
                identifier = _identifier(checkout.get("subscription"))
                if not identifier or not identifier.startswith("sub_"):
                    return None
            subscription = await self._request(f"/subscriptions/{identifier}")
        except StripePaymentError:
            return None
        if _identifier(subscription.get("id")) != identifier:
            return None
        normalized = _webhook_subscription(subscription)
        if not normalized.get("isActive"):
            return None
        product = normalized.get("productId")
        if not product:
            return None
        expires = normalized.get("expiresAt")
        if expires and datetime.fromisoformat(expires).timestamp() <= self._clock():
            return None
        metadata_owner = _text(_object(subscription.get("metadata")).get("userId"))
        if metadata_owner and owner and metadata_owner != owner:
            return None
        data: dict[str, object] = {
            "subscriptionId": identifier,
            "viaCheckoutSession": through_checkout,
        }
        if customer := normalized.get("customerId"):
            data["customerId"] = customer
        if owner or metadata_owner:
            data["userId"] = owner or metadata_owner
        result: VerifiedSubscription = {
            "productId": product,
            "transactionId": identifier,
            "autoRenews": normalized.get("autoRenews", False),
            "data": data,
        }
        if expires:
            result["expiresAt"] = expires
        if price := normalized.get("priceId"):
            result["priceId"] = price
        return result

    async def handle_webhook_event(self, request: Request) -> WebhookEvent | None:
        signature = request.headers.get(SIGNATURE_HEADER)
        if not signature:
            return None
        try:
            secret = await self._secret("STRIPE_WEBHOOK_SECRET", self._webhook_secret)
        except ApiError:
            return None
        event = read_signed_event(
            await request.body(), signature, secret, now=self._clock()
        )
        return normalize_subscription_event(event) if event is not None else None

    async def _create_checkout(
        self, user_id: str, price_id: str, quantity: int, customer: str | None
    ) -> SubscriptionUpdateResult:
        urls = resolve_checkout_redirect_urls(
            self.provider_name, "{CHECKOUT_SESSION_ID}"
        )
        if urls.using_fallback_origin:
            _log.warning(
                "Set APP_ORIGIN to configure the Stripe checkout return location."
            )
        window = int(self._clock()) // 300
        idempotency_key = sha256(
            f"checkout:{user_id}:{price_id}:{quantity}:{window}".encode()
        ).hexdigest()
        form: dict[str, str | int] = {
            "mode": "subscription",
            "payment_method_types[0]": "card",
            "line_items[0][price]": price_id,
            "line_items[0][quantity]": quantity,
            "success_url": urls.success_url,
            "cancel_url": urls.cancel_url,
            "client_reference_id": user_id,
            "metadata[userId]": user_id,
            "subscription_data[metadata][userId]": user_id,
        }
        if customer:
            form["customer"] = customer
        session = await self._request(
            "/checkout/sessions", form, idempotency_key=idempotency_key
        )
        checkout_url = _text(session.get("url"))
        if not _identifier(session.get("id")) or not checkout_url:
            return {"updated": False}
        return {"updated": False, "checkoutUrl": checkout_url}

    async def update_subscription(
        self,
        user_id: str,
        new_product_id: str,
        *,
        previous_product_id: str | None = None,
        quantity: int = 1,
    ) -> SubscriptionUpdateResult:
        del previous_product_id
        quantity = max(1, floor(quantity))
        if not _identifier(new_product_id):
            return {"updated": False}
        try:
            record = await self._payment_data(user_id)
            current_id = _identifier(record.get("subscriptionId"))
            customer = _identifier(record.get("customerId"))
            if current_id:
                subscription = await self._request(f"/subscriptions/{current_id}")
                status = _text(subscription.get("status"))
                if status in {"canceled", "incomplete_expired"}:
                    return await self._create_checkout(
                        user_id, new_product_id, quantity, customer
                    )
                item = _identifier(_subscription_item(subscription).get("id"))
                if not item or not status or not is_active_status(status):
                    return {"updated": False}
                change = await self._request(
                    f"/subscriptions/{current_id}",
                    {
                        "proration_behavior": "always_invoice",
                        "payment_behavior": "error_if_incomplete",
                        "items[0][id]": item,
                        "items[0][price]": new_product_id,
                        "items[0][quantity]": quantity,
                    },
                )
                verified = _webhook_subscription(change)
                if (
                    not verified.get("isActive")
                    or verified.get("priceId") != new_product_id
                ):
                    return {"updated": False}
                period: SubscriptionPeriod = {
                    "autoRenews": verified.get("autoRenews", False)
                }
                if expiry := verified.get("expiresAt"):
                    period["expiresAt"] = expiry
                return {"updated": True, "subscription": period}
            return await self._create_checkout(
                user_id, new_product_id, quantity, customer
            )
        except StripePaymentError:
            return {"updated": False}

    async def cancel_subscription(self, user_id: str) -> bool:
        try:
            current = _identifier(
                (await self._payment_data(user_id)).get("subscriptionId")
            )
            if not current or not await self._request(f"/subscriptions/{current}"):
                return False
            result = await self._request(
                f"/subscriptions/{current}", {"cancel_at_period_end": "true"}
            )
            return result.get("cancel_at_period_end") is True
        except StripePaymentError:
            return False

    async def create_portal_session(
        self, user_id: str, return_url: str | None = None
    ) -> dict[str, str] | None:
        try:
            customer = _identifier(
                (await self._payment_data(user_id)).get("customerId")
            )
            if not customer:
                return None
            portal = await self._request(
                "/billing_portal/sessions",
                {
                    "customer": customer,
                    "return_url": return_url or resolve_billing_portal_return_url(),
                },
            )
            identifier, url = _identifier(portal.get("id")), _text(portal.get("url"))
            return {"id": identifier, "url": url} if identifier and url else None
        except StripePaymentError:
            return None

    async def create_setup_intent(
        self, params: CreateSetupIntentParams
    ) -> SetupIntentResult:
        customer = params.get("customerId")
        key = params.get("idempotencyKey")
        metadata = {
            f"metadata[{name}]": value
            for name, value in params.get("metadata", {}).items()
        }
        if not customer:
            result = await self._request(
                "/customers",
                metadata,
                idempotency_key=f"{key}:customer" if key else None,
            )
            customer = _identifier(result.get("id"))
        if not customer or not _identifier(customer):
            raise StripePaymentError(
                "Stripe did not supply a valid customer identifier."
            )
        intent = await self._request(
            "/setup_intents",
            {
                **metadata,
                "customer": customer,
                "payment_method_types[0]": "card",
                "usage": "off_session",
            },
            idempotency_key=key,
        )
        identifier, secret = (
            _identifier(intent.get("id")),
            _text(intent.get("client_secret")),
        )
        if not identifier or not secret:
            raise StripePaymentError("Stripe did not supply a complete SetupIntent.")
        return {"id": identifier, "clientSecret": secret, "customerId": customer}

    async def get_payment_method(self, identifier: str) -> ProviderPaymentMethod | None:
        if not _identifier(identifier):
            return None
        try:
            method = await self._request(f"/payment_methods/{identifier}")
        except StripePaymentError:
            return None
        card = _object(method.get("card"))
        brand, last4 = _text(card.get("brand")), _text(card.get("last4"))
        month, year = card.get("exp_month"), card.get("exp_year")
        if not brand or not last4 or type(month) is not int or type(year) is not int:
            return None
        result: ProviderPaymentMethod = {
            "id": identifier,
            "brand": brand,
            "last4": last4,
            "expMonth": month,
            "expYear": year,
        }
        if customer := _identifier(method.get("customer")):
            result["customerId"] = customer
        return result

    async def detach_payment_method(self, identifier: str) -> bool:
        if not _identifier(identifier):
            return False
        try:
            detached = await self._request(f"/payment_methods/{identifier}/detach", {})
            return detached.get("id") == identifier and detached.get("customer") is None
        except StripePaymentError:
            return False

    async def close(self) -> None:
        await self._http.close()
