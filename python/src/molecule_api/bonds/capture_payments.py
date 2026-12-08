"""An app-local payment ledger for exercising the hosted checkout contract."""

import json
import os
from collections.abc import Callable, Mapping
from copy import deepcopy
from dataclasses import dataclass, field, fields, replace
from datetime import UTC, datetime, timedelta
from math import floor
from secrets import token_urlsafe
from time import time
from typing import Literal

from fastapi import Request

from molecule_api.bonds.stripe_webhooks import (
    DEFAULT_TOLERANCE_SECONDS,
    SIGNATURE_HEADER,
    normalize_subscription_event,
    read_signed_event,
    sign_webhook,
)
from molecule_api.http import ApiError
from molecule_api.payments import (
    CreateSetupIntentParams,
    ProviderPaymentMethod,
    SetupIntentResult,
    SubscriptionUpdateResult,
    VerifiedSubscription,
    WebhookEvent,
    is_active_status,
    resolve_billing_portal_return_url,
    resolve_checkout_redirect_urls,
)

type CaptureInterval = Literal["day", "week", "month", "year"]
type CaptureErrorKind = Literal["unsupported", "notFound", "invalidState"]
_ERROR_STATUS = {"unsupported": 501, "notFound": 404, "invalidState": 409}
_CHECKOUT_REUSE_MS = 300_000


class PaymentsCaptureError(ApiError):
    def __init__(self, kind: CaptureErrorKind, message: str) -> None:
        super().__init__(_ERROR_STATUS[kind], f"payments.capture.{kind}", message)


@dataclass(frozen=True)
class CapturePrice:
    product_id: str | None = None
    unit_amount: int | None = None
    currency: str = "usd"
    interval: CaptureInterval = "month"


@dataclass
class CapturedCheckout:
    id: str
    user_id: str
    customer_id: str
    price_id: str
    product_id: str
    quantity: int
    success_url: str
    cancel_url: str
    created_at: int
    status: Literal["open", "complete", "expired"] = "open"
    subscription_id: str | None = None


@dataclass
class CapturedSubscription:
    id: str
    item_id: str
    customer_id: str
    user_id: str
    price_id: str
    product_id: str
    quantity: int
    current_period_start: int
    current_period_end: int
    created_at: int
    status: str = "active"
    cancel_at_period_end: bool = False
    canceled_at: int | None = None


@dataclass(frozen=True)
class CaptureWebhookRequest:
    raw_body: bytes = field(repr=False)
    headers: dict[str, str] = field(repr=False)
    event: dict[str, object] = field(repr=False)

    @property
    def body(self) -> bytes:
        return self.raw_body


@dataclass
class CapturedSetupIntent:
    id: str
    client_secret: str = field(repr=False)
    customer_id: str
    metadata: dict[str, str] = field(repr=False)
    created_at: int
    payment_method_id: str | None = None


@dataclass
class CapturedPaymentMethod:
    details: ProviderPaymentMethod
    customer_id: str | None
    created_at: int


@dataclass
class CaptureRecords:
    customers: dict[str, str | None] = field(default_factory=dict)
    checkouts: dict[str, CapturedCheckout] = field(default_factory=dict)
    subscriptions: dict[str, CapturedSubscription] = field(default_factory=dict)
    refunds: list[dict[str, object]] = field(default_factory=list)
    portal_sessions: list[dict[str, object]] = field(default_factory=list)
    setup_intents: dict[str, CapturedSetupIntent] = field(
        default_factory=dict, repr=False
    )
    payment_methods: dict[str, CapturedPaymentMethod] = field(default_factory=dict)
    webhook_events: list[CaptureWebhookRequest] = field(
        default_factory=list, repr=False
    )
    webhook_deliveries: list[dict[str, object]] = field(default_factory=list)
    operations: list[dict[str, object]] = field(default_factory=list)


class PaymentsCaptureLedger:
    def __init__(self) -> None:
        self.records = CaptureRecords()
        self._counters: dict[str, int] = {}
        self.setup_intent_keys: dict[tuple[str, str], str] = {}

    def clear(self) -> None:
        for record_type in fields(self.records):
            getattr(self.records, record_type.name).clear()
        self._counters.clear()
        self.setup_intent_keys.clear()

    def next_id(self, prefix: str) -> str:
        count = self._counters.get(prefix, 0) + 1
        self._counters[prefix] = count
        return f"{prefix}_capture_{count:06d}"

    def snapshot(self) -> CaptureRecords:
        return deepcopy(self.records)


def _period_end(start: int, interval: CaptureInterval) -> int:
    timestamp = datetime.fromtimestamp(start, UTC)
    if interval == "day":
        updated = timestamp + timedelta(days=1)
    elif interval == "week":
        updated = timestamp + timedelta(weeks=1)
    else:
        offset = 12 if interval == "year" else 1
        year, month = divmod(timestamp.month - 1 + offset, 12)
        updated = timestamp.replace(year=timestamp.year + year, month=month + 1, day=1)
        updated += timedelta(days=timestamp.day - 1)
    return int(updated.timestamp())


class PaymentsCapture:
    """Simulate a Stripe-style provider with deterministic IDs and signed local events."""

    is_capture = True
    verify_flow = "subscription"
    notification_flow = "webhook"

    def __init__(
        self,
        *,
        provider_name: str = "stripe",
        catalog: Mapping[str, CapturePrice] | None = None,
        auto_complete_checkout: bool = True,
        strict_catalog: bool = False,
        webhook_secret: str | None = None,
        webhook_tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
        clock: Callable[[], float] = time,
        ledger: PaymentsCaptureLedger | None = None,
    ) -> None:
        self.provider_name = provider_name
        self.ledger = ledger if ledger is not None else PaymentsCaptureLedger()
        self._catalog = dict(catalog or {})
        self._auto_complete = auto_complete_checkout
        self._strict_catalog = strict_catalog
        self._webhook_secret = webhook_secret
        self._development_secret = token_urlsafe(32)
        self._webhook_tolerance = webhook_tolerance_seconds
        self._clock = clock

    @property
    def webhook_secret(self) -> str:
        return (
            self._webhook_secret
            or os.environ.get("PAYMENTS_CAPTURE_WEBHOOK_SECRET")
            or self._development_secret
        )

    @property
    def _records(self) -> CaptureRecords:
        return self.ledger.records

    def _now_ms(self) -> int:
        return int(self._clock() * 1000)

    def _record(self, method: str, outcome: str, **fields: object) -> None:
        self._records.operations.append(
            {"method": method, "outcome": outcome, "args": fields, "at": self._now_ms()}
        )

    def get_captured(self) -> CaptureRecords:
        return self.ledger.snapshot()

    def clear(self) -> None:
        self.ledger.clear()

    def _settle(self, subscription: CapturedSubscription) -> CapturedSubscription:
        if (
            subscription.cancel_at_period_end
            and subscription.status != "canceled"
            and self._clock() >= subscription.current_period_end
        ):
            subscription.status = "canceled"
            subscription.canceled_at = subscription.current_period_end
        return subscription

    def _latest_subscription(self, user_id: str) -> CapturedSubscription | None:
        for subscription in reversed(self._records.subscriptions.values()):
            if subscription.user_id == user_id:
                return self._settle(subscription)
        return None

    def _require_subscription(self, subscription_id: str) -> CapturedSubscription:
        if (subscription := self._records.subscriptions.get(subscription_id)) is None:
            raise PaymentsCaptureError(
                "notFound", "The captured subscription does not exist."
            )
        return self._settle(subscription)

    def _require_checkout(self, session_id: str) -> CapturedCheckout:
        if (checkout := self._records.checkouts.get(session_id)) is None:
            raise PaymentsCaptureError(
                "notFound", "The captured checkout does not exist."
            )
        return checkout

    def _customer(self, user_id: str) -> str | None:
        return next(
            (key for key, owner in self._records.customers.items() if owner == user_id),
            None,
        )

    def _create_customer(self, user_id: str | None) -> str:
        identifier = self.ledger.next_id("cus")
        self._records.customers[identifier] = user_id
        return identifier

    def _price(self, price_id: str) -> CapturePrice:
        return self._catalog.get(price_id, CapturePrice())

    def complete_checkout(
        self, session_id: str, *, outcome: Literal["paid", "declined"] = "paid"
    ) -> CapturedCheckout:
        checkout = self._require_checkout(session_id)
        if checkout.status != "open" or outcome not in {"paid", "declined"}:
            raise PaymentsCaptureError(
                "invalidState", "The captured checkout cannot be completed."
            )
        if outcome == "declined":
            checkout.status = "expired"
            return replace(checkout)
        identifier = self.ledger.next_id("sub")
        now = self._now_ms()
        start = now // 1000
        self._records.subscriptions[identifier] = CapturedSubscription(
            identifier,
            self.ledger.next_id("si"),
            checkout.customer_id,
            checkout.user_id,
            checkout.price_id,
            checkout.product_id,
            checkout.quantity,
            start,
            _period_end(start, self._price(checkout.price_id).interval),
            now,
        )
        checkout.subscription_id = identifier
        checkout.status = "complete"
        return replace(checkout)

    async def verify_subscription(
        self, subscription_id: str
    ) -> VerifiedSubscription | None:
        via_checkout = subscription_id.startswith("cs_")
        resolved_id = subscription_id
        if via_checkout:
            checkout = self._records.checkouts.get(subscription_id)
            resolved_id = checkout.subscription_id if checkout else None
        found = self._records.subscriptions.get(resolved_id) if resolved_id else None
        subscription = self._settle(found) if found else None
        if (
            subscription is None
            or not is_active_status(subscription.status)
            or subscription.current_period_end <= self._clock()
        ):
            self._record("verifySubscription", "null", subscriptionId=subscription_id)
            return None
        self._record("verifySubscription", "ok", subscriptionId=subscription_id)
        return {
            "productId": subscription.product_id,
            "priceId": subscription.price_id,
            "transactionId": subscription.id,
            "expiresAt": self._expiry(subscription),
            "autoRenews": not subscription.cancel_at_period_end,
            "data": {
                "customerId": subscription.customer_id,
                "subscriptionId": subscription.id,
                "viaCheckoutSession": via_checkout,
                "userId": subscription.user_id,
            },
        }

    def _expiry(self, subscription: CapturedSubscription) -> str:
        return (
            datetime.fromtimestamp(subscription.current_period_end, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    async def update_subscription(
        self,
        user_id: str,
        new_product_id: str,
        *,
        previous_product_id: str | None = None,
        quantity: int = 1,
    ) -> SubscriptionUpdateResult:
        quantity = max(1, floor(quantity))
        args = {
            "userId": user_id,
            "newProductId": new_product_id,
            "previousProductId": previous_product_id,
            "quantity": quantity,
        }
        if not new_product_id or (
            self._strict_catalog and new_product_id not in self._catalog
        ):
            self._record("updateSubscription", "error", **args)
            return {"updated": False}
        product_id = self._price(new_product_id).product_id or new_product_id
        subscription = self._latest_subscription(user_id)
        if subscription and subscription.status not in {
            "active",
            "trialing",
            "canceled",
            "incomplete_expired",
        }:
            self._record("updateSubscription", "error", **args)
            return {"updated": False}
        if subscription and is_active_status(subscription.status):
            subscription.price_id = new_product_id
            subscription.product_id = product_id
            subscription.quantity = quantity
            result = {
                "expiresAt": self._expiry(subscription),
                "autoRenews": not subscription.cancel_at_period_end,
            }
            self._record("updateSubscription", "ok", **args)
            return {"updated": True, "subscription": result}

        now = self._now_ms()
        for checkout in self._records.checkouts.values():
            if (
                checkout.user_id == user_id
                and checkout.price_id == new_product_id
                and checkout.quantity == quantity
                and checkout.status == "open"
                and now - checkout.created_at < _CHECKOUT_REUSE_MS
            ):
                self._record("updateSubscription", "ok", **args)
                return {"updated": False, "checkoutUrl": checkout.success_url}
        redirects = resolve_checkout_redirect_urls(
            self.provider_name, "{CHECKOUT_SESSION_ID}"
        )
        identifier = self.ledger.next_id("cs")
        customer_id = self._customer(user_id) or self._create_customer(user_id)
        success_url = redirects.success_url.replace("{CHECKOUT_SESSION_ID}", identifier)
        self._records.checkouts[identifier] = CapturedCheckout(
            identifier,
            user_id,
            customer_id,
            new_product_id,
            product_id,
            quantity,
            success_url,
            redirects.cancel_url,
            now,
        )
        if self._auto_complete:
            self.complete_checkout(identifier)
        self._record("updateSubscription", "ok", **args)
        return {"updated": False, "checkoutUrl": success_url}

    async def cancel_subscription(self, user_id: str) -> bool:
        subscription = self._latest_subscription(user_id)
        if subscription is None or subscription.status in {
            "canceled",
            "incomplete_expired",
        }:
            self._record("cancelSubscription", "error", userId=user_id)
            return False
        subscription.cancel_at_period_end = True
        self._record("cancelSubscription", "ok", userId=user_id)
        return True

    async def create_portal_session(
        self, user_id: str, return_url: str | None = None
    ) -> dict[str, str] | None:
        customer = self._customer(user_id)
        if customer is None:
            self._record("createPortalSession", "null", userId=user_id)
            return None
        result = {
            "id": self.ledger.next_id("bps"),
            "url": (
                resolve_billing_portal_return_url() if return_url is None else return_url
            ),
        }
        self._records.portal_sessions.append(
            {
                **result,
                "userId": user_id,
                "customerId": customer,
                "createdAt": self._now_ms(),
            }
        )
        self._record("createPortalSession", "ok", userId=user_id)
        return result

    async def create_setup_intent(
        self, params: CreateSetupIntentParams
    ) -> SetupIntentResult:
        key = params.get("idempotencyKey")
        retry_key = (self.provider_name, key) if key else None
        metadata = dict(params.get("metadata", {}))
        customer = params.get("customerId")
        previous = self.ledger.setup_intent_keys.get(retry_key) if retry_key else None
        if (
            previous is not None
            and (intent := self._records.setup_intents.get(previous)) is not None
        ):
            if (
                customer is not None and customer != intent.customer_id
            ) or metadata != intent.metadata:
                raise PaymentsCaptureError(
                    "invalidState", "The SetupIntent retry parameters differ."
                )
            self._record("createSetupIntent", "ok", customerId=intent.customer_id)
            return {
                "id": intent.id,
                "clientSecret": intent.client_secret,
                "customerId": intent.customer_id,
            }
        if customer and customer not in self._records.customers:
            self._record("createSetupIntent", "error")
            raise PaymentsCaptureError(
                "notFound", "The captured customer does not exist."
            )
        customer = customer or self._create_customer(metadata.get("userId"))
        identifier = self.ledger.next_id("seti")
        secret = f"{identifier}_secret_{token_urlsafe(24)}"
        self._records.setup_intents[identifier] = CapturedSetupIntent(
            identifier, secret, customer, metadata, self._now_ms()
        )
        if retry_key:
            self.ledger.setup_intent_keys[retry_key] = identifier
        self._record("createSetupIntent", "ok", customerId=customer)
        return {"id": identifier, "clientSecret": secret, "customerId": customer}

    def confirm_setup_intent(
        self,
        intent_id: str,
        *,
        brand: str = "visa",
        last4: str = "4242",
        exp_month: int = 12,
        exp_year: int | None = None,
    ) -> CapturedPaymentMethod:
        intent = self._records.setup_intents.get(intent_id)
        if intent is None:
            raise PaymentsCaptureError(
                "notFound", "The captured SetupIntent does not exist."
            )
        if intent.payment_method_id:
            raise PaymentsCaptureError(
                "invalidState", "The captured SetupIntent was already completed."
            )
        if (
            len(last4) != 4
            or not last4.isascii()
            or not last4.isdigit()
            or not 1 <= exp_month <= 12
        ):
            raise PaymentsCaptureError(
                "invalidState", "Invalid captured card metadata."
            )
        identifier = self.ledger.next_id("pm")
        details: ProviderPaymentMethod = {
            "id": identifier,
            "brand": brand,
            "last4": last4,
            "expMonth": exp_month,
            "expYear": exp_year
            if exp_year is not None
            else datetime.fromtimestamp(self._clock(), UTC).year + 3,
        }
        method = CapturedPaymentMethod(details, intent.customer_id, self._now_ms())
        self._records.payment_methods[identifier] = method
        intent.payment_method_id = identifier
        return deepcopy(method)

    async def get_payment_method(self, identifier: str) -> ProviderPaymentMethod | None:
        method = self._records.payment_methods.get(identifier)
        self._record(
            "getPaymentMethod",
            "ok" if method else "null",
            providerPaymentMethodId=identifier,
        )
        if method is None:
            return None
        details = method.details.copy()
        if method.customer_id:
            details["customerId"] = method.customer_id
        return details

    async def detach_payment_method(self, identifier: str) -> bool:
        method = self._records.payment_methods.get(identifier)
        if method is None or method.customer_id is None:
            self._record("detachPaymentMethod", "error", providerPaymentMethodId=identifier)
            return False
        method.customer_id = None
        self._record("detachPaymentMethod", "ok", providerPaymentMethodId=identifier)
        return True

    def _advance_period(
        self, subscription: CapturedSubscription, status: str
    ) -> CapturedSubscription:
        subscription.current_period_start = subscription.current_period_end
        subscription.current_period_end = _period_end(
            subscription.current_period_start,
            self._price(subscription.price_id).interval,
        )
        subscription.status = status
        return replace(subscription)

    def renew_subscription(self, subscription_id: str) -> CapturedSubscription:
        subscription = self._require_subscription(subscription_id)
        if subscription.status in {"canceled", "incomplete_expired"}:
            raise PaymentsCaptureError(
                "invalidState", "The captured subscription cannot renew."
            )
        return self._advance_period(subscription, "active")

    def fail_renewal(self, subscription_id: str) -> CapturedSubscription:
        subscription = self._require_subscription(subscription_id)
        if not is_active_status(subscription.status):
            raise PaymentsCaptureError(
                "invalidState",
                "The captured subscription cannot fail a renewal in this state.",
            )
        return self._advance_period(subscription, "past_due")

    def refund(
        self,
        subscription_id: str,
        *,
        amount: int | None = None,
        reason: str | None = None,
        cancel_subscription: bool = True,
    ) -> dict[str, object]:
        subscription = self._require_subscription(subscription_id)
        price = self._price(subscription.price_id)
        if amount is None and price.unit_amount is not None:
            amount = price.unit_amount * subscription.quantity
        result: dict[str, object] = {
            "id": self.ledger.next_id("re"),
            "subscriptionId": subscription_id,
            "amount": amount,
            "currency": price.currency,
            "reason": reason,
            "canceledSubscription": cancel_subscription,
            "createdAt": self._now_ms(),
        }
        if cancel_subscription and subscription.status != "canceled":
            subscription.status = "canceled"
            subscription.canceled_at = self._now_ms() // 1000
            subscription.cancel_at_period_end = False
        self._records.refunds.append(result)
        return result.copy()

    def _subscription_object(
        self, subscription: CapturedSubscription
    ) -> dict[str, object]:
        price = self._price(subscription.price_id)
        period = {
            "current_period_start": subscription.current_period_start,
            "current_period_end": subscription.current_period_end,
        }
        item = {
            "id": subscription.item_id,
            "object": "subscription_item",
            "quantity": subscription.quantity,
            **period,
            "price": {
                "id": subscription.price_id,
                "object": "price",
                "product": subscription.product_id,
                "unit_amount": price.unit_amount,
                "currency": price.currency,
                "recurring": {"interval": price.interval},
            },
        }
        return {
            "id": subscription.id,
            "object": "subscription",
            "customer": subscription.customer_id,
            "status": subscription.status,
            "cancel_at_period_end": subscription.cancel_at_period_end,
            "canceled_at": subscription.canceled_at,
            **period,
            "start_date": subscription.created_at // 1000,
            "livemode": False,
            "metadata": {"userId": subscription.user_id},
            "items": {"object": "list", "data": [item]},
        }

    def _checkout_object(self, checkout: CapturedCheckout) -> dict[str, object]:
        return {
            "id": checkout.id,
            "object": "checkout.session",
            "mode": "subscription",
            "status": checkout.status,
            "payment_status": "paid" if checkout.status == "complete" else "unpaid",
            "customer": checkout.customer_id,
            "subscription": checkout.subscription_id,
            "client_reference_id": checkout.user_id,
            "metadata": {"userId": checkout.user_id},
            "url": checkout.success_url,
            "success_url": checkout.success_url,
            "cancel_url": checkout.cancel_url,
            "created": checkout.created_at // 1000,
            "livemode": False,
        }

    def build_webhook_request(
        self,
        event_type: str,
        *,
        subscription_id: str | None = None,
        checkout_session_id: str | None = None,
        data_object: Mapping[str, object] | None = None,
        signed_at_ms: int | None = None,
        signing_secret: str | None = None,
    ) -> CaptureWebhookRequest:
        if subscription_id:
            data = self._subscription_object(
                self._require_subscription(subscription_id)
            )
        elif checkout_session_id:
            data = self._checkout_object(self._require_checkout(checkout_session_id))
        elif data_object is not None:
            data = dict(data_object)
        else:
            raise PaymentsCaptureError(
                "invalidState",
                "The captured event requires a subscription, checkout session, or event object.",
            )
        timestamp = (self._now_ms() if signed_at_ms is None else signed_at_ms) // 1000
        event: dict[str, object] = {
            "id": self.ledger.next_id("evt"),
            "object": "event",
            "created": timestamp,
            "type": event_type,
            "livemode": False,
            "pending_webhooks": 1,
            "request": {"id": None, "idempotency_key": None},
            "data": {"object": data},
        }
        body = json.dumps(event, separators=(",", ":"), ensure_ascii=False).encode()
        signature = sign_webhook(
            body,
            self.webhook_secret if signing_secret is None else signing_secret,
            timestamp,
        )
        request = CaptureWebhookRequest(
            body,
            {SIGNATURE_HEADER: signature, "content-type": "application/json"},
            event,
        )
        self._records.webhook_events.append(deepcopy(request))
        return request

    async def handle_webhook_event(
        self, request: Request | CaptureWebhookRequest
    ) -> WebhookEvent | None:
        if isinstance(request, Request):
            body = await request.body()
        else:
            body = request.raw_body
        signature = request.headers.get(SIGNATURE_HEADER, "")
        secret = self.webhook_secret
        if (
            body
            and signature
            and os.environ.get("NODE_ENV") == "production"
            and secret == self._development_secret
        ):
            raise RuntimeError(
                "Set PAYMENTS_CAPTURE_WEBHOOK_SECRET before serving capture webhooks in production."
            )
        event = read_signed_event(
            body,
            signature,
            secret,
            now=self._clock(),
            tolerance_seconds=self._webhook_tolerance,
        )
        result = normalize_subscription_event(event) if event is not None else None
        self._records.webhook_deliveries.append(
            {
                "verified": event is not None,
                "type": event.get("type") if event else None,
                "eventId": event.get("id") if event else None,
                "result": deepcopy(result),
                "receivedAt": self._now_ms(),
            }
        )
        self._record(
            "handleWebhookEvent",
            "ok" if event else "null",
            **({"type": event["type"]} if event else {"signed": bool(signature)}),
        )
        return result

    def _refuse(self, method: str, **fields: object) -> PaymentsCaptureError:
        self._record(method, "refused", **fields)
        return PaymentsCaptureError(
            "unsupported",
            "Payment capture simulates hosted checkout and signed webhooks.",
        )

    async def verify_receipt(self, _receipt: str, product_id: str) -> None:
        raise self._refuse("verifyReceipt", productId=product_id)

    async def verify_purchase(self, _receipt: str, product_id: str) -> None:
        raise self._refuse("verifyPurchase", productId=product_id)

    async def parse_notification(self, body: object) -> None:
        raise self._refuse("parseNotification", bodyType=type(body).__name__)
