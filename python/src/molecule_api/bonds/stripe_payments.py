"""Stripe checkout, subscription, card, and portal operations over its public API."""

import logging
import os
import re
from collections.abc import Callable, Mapping
from datetime import datetime
from hashlib import sha256
from math import floor, isfinite
from time import time
from urllib.parse import urlencode, urlsplit

import httpx
from fastapi import Request

from molecule_api.bond import BondRegistry
from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.bonds.stripe_webhooks import (
    SIGNATURE_HEADER,
    normalize_subscription_event,
    normalize_subscription_status,
    read_signed_event,
)
from molecule_api.http import ApiError
from molecule_api.payments import (
    STRIPE_SECRET_KEY_DEFINITION,
    CreateSetupIntentParams,
    NormalizedSubscription,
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
STRIPE_API_VERSION = "2026-07-29.dahlia"
_CONNECT_EVENTS = {
    "account.updated",
    "payout.created",
    "transfer.created",
    "application_fee.refunded",
}
_PROFILE_FIELDS = {
    "name": "name",
    "url": "url",
    "productDescription": "product_description",
    "supportEmail": "support_email",
    "supportPhone": "support_phone",
    "mcc": "mcc",
}


class StripePaymentError(RuntimeError):
    """A payment operation failed without exposing provider response details."""


class _StripeCardError(StripePaymentError):
    def __init__(self, failure: Mapping[str, object], secret: str) -> None:
        super().__init__("Stripe declined the payment.")
        self.intent = _object(failure.get("payment_intent"))
        self.code = _identifier(failure.get("decline_code"))
        message = _text(failure.get("message"))
        self.message = message.replace(secret, "[REDACTED]") if message else None


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _identifier(value: object) -> str | None:
    value = value.get("id") if isinstance(value, Mapping) else value
    return value if isinstance(value, str) and _ID.fullmatch(value) else None


def _required_identifier(value: object) -> str:
    result = _identifier(value)
    if result is None:
        raise StripePaymentError("Stripe requires a valid resource identifier.")
    return result


def _metadata(values: Mapping[str, object]) -> dict[str, str]:
    return {
        f"metadata[{name}]": value
        for name, value in values.items()
        if isinstance(value, str)
    }


def _stripe_form(params: Mapping[str, object]) -> dict[str, str | int | float]:
    result: dict[str, str | int | float] = {}

    def field(key: str, value: object) -> None:
        if isinstance(value, Mapping):
            for name, child in value.items():
                field(f"{key}[{name}]", child)
        elif isinstance(value, (list, tuple)):
            for index, child in enumerate(value):
                field(f"{key}[{index}]", child)
        elif isinstance(value, bool):
            result[key] = "true" if value else "false"
        elif isinstance(value, (str, int, float)):
            result[key] = value
        elif value is None:
            result[key] = ""
        else:
            raise TypeError(
                f"Unsupported Stripe form value of type {type(value).__name__}"
            )

    for key, value in params.items():
        field(key, value)
    return result


def _subscription_result(raw: Mapping[str, object]) -> dict[str, object]:
    items = _object(raw.get("items")).get("data")
    normalized = []
    first = _subscription_item(raw)
    for item in map(_object, items if isinstance(items, list) else []):
        fields = {key: item[key] for key in ("id", "quantity") if key in item}
        if price := _object(item.get("price")):
            fields["price"] = {
                key: price[key]
                for key in ("id", "product")
                if isinstance(price.get(key), str)
            }
        normalized.append(fields)
    result: dict[str, object] = {
        "id": _required_identifier(raw.get("id")),
        "items": {"data": normalized},
        "current_period_start": first.get("current_period_start") or 0,
        "current_period_end": first.get("current_period_end") or 0,
        **{
            name: raw[name]
            for name in ("status", "cancel_at_period_end", "canceled_at")
            if name in raw
        },
    }
    if customer := _identifier(raw.get("customer")):
        result["customer"] = customer
    return result


def normalize_subscription(value: Mapping[str, object]) -> NormalizedSubscription:
    raw = value.get("status")
    price = _object(_subscription_item(value).get("price"))
    start, end = value.get("current_period_start"), value.get("current_period_end")
    result: NormalizedSubscription = {
        "provider": "stripe",
        "subscriptionId": _required_identifier(value.get("id")),
        "productId": _text(price.get("product")) or "",
        "status": normalize_subscription_status(raw),
        "isActive": raw in ("active", "trialing"),
        "currentPeriodStart": int(start) * 1000
        if isinstance(start, (int, float))
        else 0,
        "currentPeriodEnd": int(end) * 1000 if isinstance(end, (int, float)) else 0,
        "willRenew": not value.get("cancel_at_period_end"),
        "rawData": value,
    }
    if isinstance(canceled := value.get("canceled_at"), (int, float)) and canceled:
        result["canceledAt"] = int(canceled) * 1000
    return result


def _charge_failure(
    intent: Mapping[str, object], failure: str | None, decline_code: str | None
) -> dict[str, object]:
    result: dict[str, object] = {
        "id": _identifier(intent.get("id")),
        "status": "requires_action"
        if intent.get("status") == "requires_action"
        else "failed",
        "amountCents": 0,
    }
    if failure:
        result["failureMessage"] = failure
    if decline_code:
        result["declineCode"] = decline_code
    return result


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
        STRIPE_SECRET_KEY_DEFINITION,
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
        form: Mapping[str, str | int | float] | None = None,
        *,
        idempotency_key: str | None = None,
        account: str | None = None,
        method: str | None = None,
        query: Mapping[str, str | int] | None = None,
    ) -> Mapping[str, object]:
        key = await self._secret("STRIPE_SECRET_KEY", self._key)
        headers = {
            "Authorization": f"Bearer {key}",
            "Accept": "application/json",
            "Stripe-Version": STRIPE_API_VERSION,
        }
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        if account:
            headers["Stripe-Account"] = _required_identifier(account)
        try:
            url = self._endpoint + path + (f"?{urlencode(query)}" if query else "")
            body = None
            if form is not None:
                headers["Content-Type"] = "application/x-www-form-urlencoded"
                body = urlencode(form).encode()
            verb = method or ("GET" if form is None else "POST")
            response = await self._http.request(verb, url, body, headers)
            if not response.is_success:
                if response.status_code == 402:
                    failure = _object(_object(response.json()).get("error"))
                    if failure.get("type") == "card_error":
                        raise _StripeCardError(failure, key)
                raise StripePaymentError(
                    f"Stripe returned HTTP {response.status_code}."
                )
            result = response.json()
            if not isinstance(result, Mapping):
                raise StripePaymentError("Stripe returned an invalid payment response.")
            failure = _object(result.get("last_payment_error"))
            if message := _text(failure.get("message")):
                result = {
                    **result,
                    "last_payment_error": {
                        **failure,
                        "message": message.replace(key, "[REDACTED]"),
                    },
                }
            return result
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            raise StripePaymentError("Stripe payment request failed.") from None

    async def create_checkout_session(
        self,
        price_id: str,
        success_url: str,
        cancel_url: str,
        *,
        quantity: float = 1,
        customer_id: str | None = None,
        client_reference_id: str | None = None,
        metadata: Mapping[str, str] | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, object]:
        values: dict[str, object] = {
            "mode": "subscription",
            "payment_method_types": ["card"],
            "line_items": [{"price": price_id, "quantity": max(1, floor(quantity))}],
            "success_url": success_url,
            "cancel_url": cancel_url,
        }
        if customer_id:
            values["customer"] = _required_identifier(customer_id)
        if client_reference_id is not None:
            values["client_reference_id"] = client_reference_id
        if metadata is not None:
            values.update(
                {"metadata": metadata, "subscription_data": {"metadata": metadata}}
            )
        session = await self._request(
            "/checkout/sessions", _stripe_form(values), idempotency_key=idempotency_key
        )
        return {
            "id": _required_identifier(session.get("id")),
            "url": session.get("url"),
        }

    async def get_checkout_session(self, session_id: str) -> dict[str, object]:
        session = await self._request(
            f"/checkout/sessions/{_required_identifier(session_id)}"
        )
        raw_ref = session.get("client_reference_id")
        metadata = _object(session.get("metadata"))
        meta_user_id = metadata.get("userId")
        client_reference_id = (
            raw_ref.strip()
            if isinstance(raw_ref, str) and raw_ref.strip()
            else meta_user_id.strip()
            if isinstance(meta_user_id, str) and meta_user_id.strip()
            else None
        )
        result: dict[str, object] = {
            "id": _required_identifier(session.get("id")),
            "url": session.get("url"),
            "clientReferenceId": client_reference_id,
        }
        if subscription := _identifier(session.get("subscription")):
            result["subscription"] = subscription
        return result

    async def get_subscription(self, subscription_id: str) -> dict[str, object]:
        raw = await self._request(
            f"/subscriptions/{_required_identifier(subscription_id)}",
            query={"expand[0]": "items.data"},
        )
        return _subscription_result(raw)

    async def cancel_stripe_subscription(
        self, subscription_id: str
    ) -> dict[str, object]:
        raw = await self._request(
            f"/subscriptions/{_required_identifier(subscription_id)}", method="DELETE"
        )
        return _subscription_result(raw)

    async def update_stripe_subscription(
        self, subscription_id: str, params: Mapping[str, object]
    ) -> dict[str, object]:
        raw = await self._request(
            f"/subscriptions/{_required_identifier(subscription_id)}",
            _stripe_form(params),
        )
        return _subscription_result(raw)

    async def create_customer_portal_session(
        self, customer_id: str, return_url: str | None = None
    ) -> dict[str, str] | None:
        try:
            form = {"customer": _required_identifier(customer_id)}
            if return_url is not None:
                form["return_url"] = return_url
            elif configured := os.getenv("APP_ORIGIN") or os.getenv("ORIGIN"):
                form["return_url"] = configured
            session = await self._request("/billing_portal/sessions", form)
            identifier, url = _identifier(session.get("id")), _text(session.get("url"))
            return {"id": identifier, "url": url} if identifier and url else None
        except StripePaymentError:
            return None

    async def verify_webhook_signature(
        self, body: bytes | str, signature: str
    ) -> dict[str, object]:
        secret = await self._secret("STRIPE_WEBHOOK_SECRET", self._webhook_secret)
        event = read_signed_event(
            body.encode() if isinstance(body, str) else body,
            signature,
            secret,
            now=self._clock(),
        )
        if not event:
            raise StripePaymentError("Stripe webhook authentication failed.")
        return {
            "type": event["type"],
            "data": {"object": _object(_object(event.get("data")).get("object"))},
        }

    async def report_usage_overage(
        self,
        customer_id: str,
        amount_cents: float,
        price_id: str,
        *,
        idempotency_key: str,
        currency: str = "usd",
        subscription_id: str | None = None,
        description: str | None = None,
        metadata: Mapping[str, str] | None = None,
    ) -> dict[str, object]:
        if not isfinite(amount_cents) or not idempotency_key:
            raise ValueError(
                "A Stripe usage overage requires a finite amount and an idempotency key."
            )
        form: dict[str, str | int] = {
            "customer": _required_identifier(customer_id),
            "amount": floor(amount_cents + 0.5),
            "currency": currency,
            **_metadata({**(metadata or {}), "overagePriceId": price_id}),
        }
        if subscription_id:
            form["subscription"] = _required_identifier(subscription_id)
        if description is not None:
            form["description"] = description
        invoice = await self._request(
            "/invoiceitems", form, idempotency_key=idempotency_key
        )
        return {
            "id": _required_identifier(invoice.get("id")),
            "amountCents": invoice.get("amount"),
        }

    async def charge_off_session(
        self,
        customer_id: str,
        amount_cents: float,
        *,
        idempotency_key: str,
        payment_method_id: str | None = None,
        currency: str = "usd",
        description: str | None = None,
        metadata: Mapping[str, str] | None = None,
    ) -> dict[str, object]:
        if not isfinite(amount_cents) or amount_cents < 0.5:
            raise ValueError("chargeOffSession requires a positive amountCents")
        if not idempotency_key:
            raise ValueError(
                "An off-session Stripe payment requires an idempotency key."
            )
        amount = floor(amount_cents + 0.5)
        customer_id = _required_identifier(customer_id)
        method = (
            _required_identifier(payment_method_id)
            if payment_method_id
            else await self._default_card(customer_id)
        )
        if not method:
            return _charge_failure({}, "No saved card on file for this customer.", None)
        form: dict[str, str | int] = {
            "customer": customer_id,
            "amount": amount,
            "currency": currency,
            "payment_method": method,
            "off_session": "true",
            "confirm": "true",
            "automatic_payment_methods[enabled]": "true",
            "automatic_payment_methods[allow_redirects]": "never",
            **_metadata(metadata or {}),
        }
        if description is not None:
            form["description"] = description
        try:
            intent = await self._request(
                "/payment_intents", form, idempotency_key=idempotency_key
            )
        except _StripeCardError as error:
            return _charge_failure(error.intent, error.message, error.code)
        if intent.get("status") == "succeeded":
            return {
                "id": _required_identifier(intent.get("id")),
                "status": "succeeded",
                "amountCents": intent.get("amount_received") or amount,
            }
        failure = _object(intent.get("last_payment_error"))
        return _charge_failure(
            intent,
            _text(failure.get("message")),
            _identifier(failure.get("decline_code")),
        )

    async def _default_card(self, customer_id: str) -> str | None:
        try:
            customer = await self._request(f"/customers/{customer_id}")
        except StripePaymentError:
            customer = {}
        if not customer.get("deleted"):
            method = _identifier(
                _object(customer.get("invoice_settings")).get("default_payment_method")
            )
            if method:
                return method
        methods = await self._request(
            "/payment_methods",
            query={"customer": customer_id, "type": "card", "limit": 1},
        )
        values = methods.get("data")
        return _identifier(values[0]) if isinstance(values, list) and values else None

    async def create_connected_account(
        self,
        account_type: str,
        country: str,
        email: str,
        *,
        business_profile: Mapping[str, str] | None = None,
        metadata: Mapping[str, str] | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, str]:
        profile = business_profile or {}
        response = await self._request(
            "/accounts",
            {
                "type": account_type,
                "country": country,
                "email": email,
                **{
                    f"business_profile[{field}]": profile[name]
                    for name, field in _PROFILE_FIELDS.items()
                    if name in profile
                },
                **_metadata(metadata or {}),
            },
            idempotency_key=idempotency_key,
        )
        return {"id": _required_identifier(response.get("id"))}

    async def create_account_link(
        self,
        account_id: str,
        return_url: str,
        refresh_url: str,
        link_type: str,
        *,
        idempotency_key: str | None = None,
    ) -> dict[str, object]:
        response = await self._request(
            "/account_links",
            {
                "account": _required_identifier(account_id),
                "return_url": return_url,
                "refresh_url": refresh_url,
                "type": link_type,
            },
            idempotency_key=idempotency_key,
        )
        return {"url": response.get("url"), "expiresAt": response.get("expires_at")}

    async def create_transfer(
        self,
        amount: int,
        currency: str,
        destination: str,
        *,
        source_transaction: str | None = None,
        transfer_group: str | None = None,
        metadata: Mapping[str, str] | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, object]:
        form: dict[str, str | int] = {
            "amount": amount,
            "currency": currency,
            "destination": _required_identifier(destination),
            **_metadata(metadata or {}),
        }
        if source_transaction is not None:
            form["source_transaction"] = _required_identifier(source_transaction)
        if transfer_group is not None:
            form["transfer_group"] = transfer_group
        response = await self._request(
            "/transfers", form, idempotency_key=idempotency_key
        )
        result: dict[str, object] = {
            "id": _required_identifier(response.get("id")),
            "amount": response.get("amount"),
            "currency": response.get("currency"),
            "destination": _identifier(response.get("destination")) or "",
        }
        if response.get("transfer_group") is not None:
            result["transferGroup"] = response["transfer_group"]
        return result

    async def create_payout(
        self,
        account_id: str,
        amount: int,
        currency: str,
        *,
        method: str | None = None,
        metadata: Mapping[str, str] | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, object]:
        form: dict[str, str | int] = {
            "amount": amount,
            "currency": currency,
            **_metadata(metadata or {}),
        }
        if method is not None:
            form["method"] = method
        response = await self._request(
            "/payouts", form, account=account_id, idempotency_key=idempotency_key
        )
        return {
            "id": _required_identifier(response.get("id")),
            "amount": response.get("amount"),
            "currency": response.get("currency"),
            "status": response.get("status"),
            "arrivalDate": response.get("arrival_date"),
        }

    async def get_account_status(self, account_id: str) -> dict[str, object]:
        response = await self._request(f"/accounts/{_required_identifier(account_id)}")
        requirements = _object(response.get("requirements")).get("currently_due")
        due = requirements if isinstance(requirements, list) else []
        result: dict[str, object] = {
            "id": _required_identifier(response.get("id")),
            "chargesEnabled": response.get("charges_enabled") is True,
            "payoutsEnabled": response.get("payouts_enabled") is True,
            "requirementsCurrent": not due,
            "currentlyDue": list(due),
        }
        if (account_type := response.get("type")) is not None:
            result["type"] = account_type
        return result

    async def process_connect_webhook(
        self,
        headers: Mapping[str, str | list[str]],
        body: bytes | str,
    ) -> dict[str, object]:
        def first(name: str) -> str | None:
            value = headers.get(name)
            return _text(value[0] if isinstance(value, list) and value else value)

        signature = first(SIGNATURE_HEADER)
        if not signature:
            raise StripePaymentError("Missing stripe-signature header")
        event = await self.verify_webhook_signature(body, signature)
        event_type = event["type"]
        data = _object(_object(event.get("data")).get("object"))
        result: dict[str, object] = {
            "type": event_type if event_type in _CONNECT_EVENTS else "unknown",
            "rawType": event_type,
            "data": data,
        }
        if isinstance(data.get("id"), str):
            result["resourceId"] = data["id"]
        if account := first("stripe-account") or _text(data.get("account")):
            result["accountId"] = account
        return result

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
        session = await self.create_checkout_session(
            price_id,
            urls.success_url,
            urls.cancel_url,
            quantity=quantity,
            customer_id=customer,
            client_reference_id=user_id,
            metadata={"userId": user_id},
            idempotency_key=idempotency_key,
        )
        checkout_url = _text(session.get("url"))
        if not checkout_url:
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
            return await self.create_customer_portal_session(
                customer,
                return_url or resolve_billing_portal_return_url(),
            )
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
