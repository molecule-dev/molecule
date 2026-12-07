"""Optional User routes for server-verified payment and subscription operations."""

import hmac
import os
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from math import isfinite

from fastapi import APIRouter, Request, Response
from fastapi.responses import PlainTextResponse

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row
from molecule_api.entitlements import Entitlements
from molecule_api.http import ApiError, json_response
from molecule_api.i18n import I18nProvider
from molecule_api.payments import (
    PaymentProvider,
    PaymentRecord,
    PaymentRecordService,
    Payments,
    Plan,
    PlanService,
    VerifiedSubscription,
    is_active_status,
    resolve_billing_portal_return_url,
)
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.payment_records import PaymentRecordConflictError
from molecule_api.secrets import Secrets
from molecule_api.session import Session, unauthorized

type AuthenticateSelf = Callable[[Request, str], Awaitable[Session]]
type PublicUser = Callable[[Row], Mapping[str, object]]
_CANCEL_EVENTS = {"canceled", "expired", "refund", "revoked"}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _data(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _expiry(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    if isinstance(value, str) and value:
        parsed = datetime.fromisoformat(value)
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    return None


async def _body(request: Request) -> Mapping[str, object]:
    if request.method == "GET" or not await request.body():
        return {}
    try:
        content = await request.json()
    except (ValueError, RecursionError):
        raise ApiError(400, "resource.error.badRequest", "Invalid request.") from None
    if not isinstance(content, Mapping):
        raise ApiError(400, "resource.error.badRequest", "Invalid request.")
    return content


def _quantity(raw: object) -> int:
    if isinstance(raw, (str, int, float)):
        try:
            value = float(raw)
        except (ValueError, OverflowError):
            return 1
        if isfinite(value):
            return max(1, min(1000, int(value)))
    return 1


class UserPayments:
    """Bind verified provider operations to the authenticated account and plan catalog."""

    def __init__(
        self,
        store: DataStore,
        bonds: BondRegistry,
        authenticate_self: AuthenticateSelf,
        public_user: PublicUser,
        rate_limit: RateLimitProvider,
    ) -> None:
        self.store = store
        self.bonds = bonds
        self.payments = Payments(bonds)
        self.authenticate_self = authenticate_self
        self.public_user = public_user
        self.rate_limit = rate_limit

    def add_routes(self, router: APIRouter) -> None:
        router.add_api_route("/users/{id}/plan", self.update_plan, methods=["PATCH"])
        router.add_api_route(
            "/users/{id}/verify-payment/{provider}", self.verify, methods=["GET"]
        )
        router.add_api_route(
            "/users/{id}/verify-payment/{provider}", self.verify, methods=["POST"]
        )
        router.add_api_route(
            "/users/{id}/billing-portal/{provider}", self.portal, methods=["POST"]
        )
        router.add_api_route(
            "/users/payment-notification/{provider}",
            self.notification,
            methods=["POST"],
        )

    def _error(
        self, status: int, key: str, fallback: str, provider: str = ""
    ) -> ApiError:
        i18n = self.bonds.get("i18n")
        if isinstance(i18n, I18nProvider):
            fallback = i18n.translate(key, {"provider": provider}, default=fallback)
        return ApiError(status, key, fallback)

    async def _authorize(self, request: Request, route_id: str) -> str:
        user_id = (await self.authenticate_self(request, route_id)).user_id
        address = request.client.host if request.client else "unknown"
        for key, limit in (
            (f"auth:billing:ip:{address}", 60),
            (f"auth:billing:acct:{user_id}", 10),
        ):
            result = await self.rate_limit.consume(
                key, window_ms=900_000, maximum=limit
            )
            if not result.allowed:
                raise ApiError(
                    429,
                    "user.error.tooManyRequests",
                    "Too many attempts. Please wait and try again.",
                    headers={"Retry-After": str(result.retry_after or 1)},
                )
        return user_id

    def _provider(self, name: str) -> PaymentProvider:
        provider = self.payments.get_provider(name)
        if provider is None:
            raise self._error(
                503,
                "user.payment.verificationNotConfigured",
                f"Payment verification is not configured for {name}.",
                name,
            )
        return provider

    def _services(self, provider: str) -> tuple[PlanService, PaymentRecordService]:
        plans, records = self.bonds.get("plans"), self.bonds.get("paymentRecords")
        if not isinstance(plans, PlanService) or not isinstance(
            records, PaymentRecordService
        ):
            raise self._error(
                503,
                "user.payment.verificationNotConfigured",
                f"Payment verification is not configured for {provider}.",
                provider,
            )
        return plans, records

    @staticmethod
    def _plan_for_product(
        plans: PlanService, provider: str, product: str | None, price: str | None
    ) -> Plan | None:
        for identifier in (product, price):
            if (
                identifier
                and (plan := plans.find_plan_by_product_id(identifier))
                and plan["platformKey"] == provider
            ):
                return plan
        return None

    def _invalidate(self, user_id: str) -> None:
        Entitlements(self.bonds).invalidate_plan(user_id)

    async def _confirm_payment(
        self,
        request: Request,
        provider: PaymentProvider,
        plans: PlanService,
        user_id: str,
    ) -> tuple[VerifiedSubscription | None, bool, str | None]:
        name = provider.provider_name
        verify_subscription = getattr(provider, "verify_subscription", None)
        flow = getattr(provider, "verify_flow", None)
        body = await _body(request)
        if flow == "subscription" or (flow is None and callable(verify_subscription)):
            identifier = _text(body.get("subscriptionId")) or next(
                (
                    value
                    for key in ("subscriptionId", "subscription_id", "token")
                    if (value := request.query_params.get(key))
                ),
                None,
            )
            if not identifier:
                raise self._error(
                    400,
                    "user.payment.subscriptionIdRequired",
                    "subscriptionId is required.",
                    name,
                )
            if not callable(verify_subscription):
                raise self._error(
                    503,
                    "user.payment.verificationNotConfigured",
                    f"Payment verification is not configured for {name}.",
                    name,
                )
            bound_verify = getattr(provider, "verify_subscription_for_user", None)
            if callable(bound_verify):
                return await bound_verify(user_id, identifier), True, None
            return await verify_subscription(identifier), True, None

        receipt, plan_key = _text(body.get("receipt")), _text(body.get("planKey"))
        if not receipt or not plan_key:
            raise self._error(
                400,
                "user.payment.receiptAndPlanRequired",
                "receipt and planKey are required.",
                name,
            )
        plan = plans.find_plan(plan_key)
        if not plan or plan["platformKey"] != name or not plan["platformProductId"]:
            raise self._error(
                400, "user.payment.invalidPlan", f"Invalid plan for {name}.", name
            )
        bound_verify = getattr(provider, "verify_receipt_for_user", None)
        if callable(bound_verify):
            return (
                await bound_verify(user_id, receipt, plan["platformProductId"]),
                False,
                receipt,
            )
        verify_receipt = getattr(provider, "verify_receipt", None) or getattr(
            provider, "verify_purchase", None
        )
        if not callable(verify_receipt):
            raise self._error(
                503,
                "user.payment.verificationNotConfigured",
                f"Payment verification is not configured for {name}.",
                name,
            )
        return await verify_receipt(receipt, plan["platformProductId"]), False, receipt

    def _claimed(self, provider: str) -> ApiError:
        return self._error(
            403,
            "user.payment.transactionAlreadyClaimed",
            "This purchase is already associated with another account.",
            provider,
        )

    async def _bind_transaction(
        self,
        records: PaymentRecordService,
        name: str,
        user_id: str,
        verified: VerifiedSubscription,
        receipt: str | None,
        subscription_flow: bool,
    ) -> None:
        data = _data(verified.get("data"))
        transaction_id = verified["transactionId"]
        claimed = await records.find_by_transaction(name, transaction_id)
        if claimed and claimed["userId"] != user_id:
            raise self._claimed(name)
        metadata_owner = _text(data.get("userId"))
        if metadata_owner and metadata_owner != user_id:
            raise self._error(
                403,
                "user.payment.subscriptionOwnershipMismatch",
                "This subscription does not belong to your account.",
                name,
            )
        verified_customer = _text(data.get("customerId"))
        if verified_customer:
            await self.store.lock_key(f"payment-customer:{name}:{verified_customer}")
            known = await records.find_by_customer_data(
                name, "customerId", verified_customer
            )
            if known and known["userId"] != user_id:
                raise self._claimed(name)
        if subscription_flow:
            previous = await records.find_by_user_id(user_id, name)
            stored_customer = _text(
                _data(previous.get("data") if previous else None).get("customerId")
            )
            allowed = (
                stored_customer == verified_customer
                if stored_customer
                else data.get("viaCheckoutSession") is True
            )
            if not allowed:
                raise self._error(
                    403,
                    "user.payment.subscriptionOwnershipMismatch",
                    "This subscription does not belong to your account.",
                    name,
                )
        if claimed:
            return
        record: PaymentRecord = {
            "userId": user_id,
            "platformKey": name,
            "transactionId": transaction_id,
            "productId": verified["productId"],
            "data": verified.get("data", {}),
        }
        if receipt:
            record["receipt"] = receipt
        try:
            await records.store(record)
        except PaymentRecordConflictError:
            owner = await records.find_by_transaction(name, transaction_id)
            if not owner or owner["userId"] != user_id:
                raise self._claimed(name) from None

    async def verify(self, request: Request, id: str, provider: str) -> Response:
        user_id = await self._authorize(request, id)
        selected = self._provider(provider)
        plans, records = self._services(provider)
        verified, subscription_flow, receipt = await self._confirm_payment(
            request, selected, plans, user_id
        )
        failure = self._error(
            400,
            "user.payment.verificationFailed",
            f"Payment verification for {provider} failed.",
            provider,
        )
        if not verified or not _text(verified.get("transactionId")):
            raise failure
        try:
            expires = _expiry(verified.get("expiresAt"))
        except ValueError:
            raise failure from None
        if expires is not None and expires <= datetime.now(UTC):
            raise failure
        plan = self._plan_for_product(
            plans, provider, verified.get("productId"), verified.get("priceId")
        )
        if plan is None:
            raise self._error(
                400, "user.payment.unknownPlan", "Unknown plan.", provider
            )
        async with self.store.transaction():
            if await self.store.find_one_for_update("users", id=user_id) is None:
                raise unauthorized()
            await self._bind_transaction(
                records, provider, user_id, verified, receipt, subscription_flow
            )
            user = await self.store.update(
                "users",
                {
                    "planKey": plan["planKey"],
                    "planExpiresAt": expires,
                    "planAutoRenews": verified.get("autoRenews", False),
                    "updatedAt": datetime.now(UTC),
                },
                id=user_id,
            )
            if user is None:
                raise unauthorized()
        self._invalidate(user_id)
        return json_response({"props": self.public_user(user)})

    async def portal(self, request: Request, id: str, provider: str) -> Response:
        user_id = await self._authorize(request, id)
        selected = self._provider(provider)
        create_portal_session = getattr(selected, "create_portal_session", None)
        if not callable(create_portal_session):
            raise self._error(
                400,
                "user.payment.portalNotSupported",
                f"{provider} does not offer a billing portal.",
                provider,
            )
        body = await _body(request)
        url = resolve_billing_portal_return_url(_text(body.get("returnPath")))
        portal = await create_portal_session(user_id, return_url=url)
        if not portal or not portal.get("url"):
            raise self._error(
                404,
                "user.payment.noBillingAccount",
                f"No {provider} billing account found for this user.",
                provider,
            )
        response = json_response({"id": portal["id"], "url": portal["url"]})
        response.headers["Cache-Control"] = "no-store"
        return response

    async def update_plan(self, request: Request, id: str) -> Response:
        user_id = await self._authorize(request, id)
        fields = await _body(request)
        key = fields.get("planKey")
        if not isinstance(key, str):
            raise self._error(
                400, "user.error.planKeyRequired", "A planKey is required."
            )
        plans = self.bonds.get("plans")
        plan = plans.find_plan(key) if isinstance(plans, PlanService) else None
        if key and plan is None:
            raise self._error(400, "user.error.invalidPlan", "Invalid plan.")
        async with self.store.transaction():
            user = await self.store.find_one_for_update("users", id=user_id)
            if user is None:
                raise unauthorized()
            current_key = _text(user.get("planKey")) or ""
            previous = (
                plans.find_plan(current_key) if isinstance(plans, PlanService) else None
            )
            if not key:
                update = await self._downgrade(user_id, user, previous)
            else:
                checkout, update = await self._update_paid_plan(
                    user_id, plan, previous, _quantity(fields.get("quantity"))
                )
                if checkout:
                    return json_response({"checkoutUrl": checkout}, 201)
            user = await self.store.update(
                "users", {**update, "updatedAt": datetime.now(UTC)}, id=user_id
            )
            if user is None:
                raise unauthorized()
        self._invalidate(user_id)
        return json_response({"props": self.public_user(user)})

    async def _downgrade(
        self, user_id: str, user: Row, previous: Plan | None
    ) -> dict[str, object]:
        try:
            expiry = _expiry(user.get("planExpiresAt"))
        except ValueError:
            expiry = None
        active = expiry is not None and expiry > datetime.now(UTC)
        if (
            active
            and user.get("planAutoRenews")
            and previous
            and previous["platformKey"]
        ):
            provider = self.payments.get_provider(previous["platformKey"])
            cancel = getattr(provider, "cancel_subscription", None)
            if callable(cancel) and not await cancel(user_id):
                raise self._error(
                    400,
                    "user.error.failedToUpdateSubscription",
                    "Could not update the subscription.",
                )
            if callable(cancel) and getattr(provider, "cancel_immediately", False):
                return {"planKey": "", "planExpiresAt": None, "planAutoRenews": False}
        return {
            "planKey": user.get("planKey") if active else "",
            "planAutoRenews": False,
        }

    async def _update_paid_plan(
        self,
        user_id: str,
        plan: Plan | None,
        previous: Plan | None,
        quantity: int,
    ) -> tuple[str | None, dict[str, object]]:
        provider = (
            self.payments.get_provider(plan["platformKey"])
            if plan and plan["platformKey"]
            else None
        )
        update = getattr(provider, "update_subscription", None)
        if not plan or not plan["platformProductId"] or not callable(update):
            raise self._error(
                400,
                "user.error.subscriptionActivationRequiresVerification",
                "Subscription activation requires payment verification.",
            )
        result = await update(
            user_id,
            plan["platformProductId"],
            previous_product_id=previous["platformProductId"] if previous else None,
            quantity=quantity,
        )
        if checkout := _text(result.get("checkoutUrl")):
            return checkout, {}
        if not result.get("updated"):
            raise self._error(
                400,
                "user.error.failedToUpdateSubscription",
                "Could not update the subscription.",
            )
        subscription = _data(result.get("subscription"))
        fields: dict[str, object] = {"planKey": plan["planKey"]}
        if "expiresAt" in subscription:
            fields["planExpiresAt"] = _expiry(subscription["expiresAt"])
        if "autoRenews" in subscription:
            fields["planAutoRenews"] = subscription["autoRenews"] is True
        return None, fields

    async def _authorize_notification(self, request: Request) -> None:
        if os.getenv("PAYMENT_NOTIFICATION_REQUIRE_SECRET", "true") == "false":
            return
        expected = await Secrets(self.bonds).get("PAYMENT_NOTIFICATION_SECRET")
        supplied = request.headers.get("x-payment-notification-secret", "")
        if (
            not expected
            or not supplied
            or not hmac.compare_digest(expected.encode(), supplied.encode())
        ):
            raise self._error(
                401,
                "user.error.webhookUnauthorized",
                "Unauthorized payment notification.",
            )

    async def notification(self, request: Request, provider: str) -> Response:
        selected = self.payments.get_provider(provider)
        flow = getattr(selected, "notification_flow", None)
        decode_webhook = getattr(selected, "handle_webhook_event", None)
        webhook = flow == "webhook" or (flow is None and callable(decode_webhook))
        if not webhook:
            await self._authorize_notification(request)
        if selected is None:
            return PlainTextResponse("OK")
        plans, records = self.bonds.get("plans"), self.bonds.get("paymentRecords")
        if webhook and callable(decode_webhook):
            event = await decode_webhook(request)
            if not event:
                return json_response({"error": "Invalid webhook event"}, 400)
            subscription = _data(event.get("subscription"))
        else:
            decode = getattr(selected, "parse_notification", None)
            event = await decode(await _body(request)) if callable(decode) else None
            subscription = _data(event)
        if (
            not event
            or not isinstance(plans, PlanService)
            or not isinstance(records, PaymentRecordService)
        ):
            return PlainTextResponse("OK")
        transaction_id = _text(subscription.get("transactionId"))
        customer_id = _text(subscription.get("customerId"))
        if transaction_id:
            owner = await records.find_by_transaction(provider, transaction_id)
        elif webhook and customer_id:
            owner = await records.find_by_customer_data(
                provider, "customerId", customer_id
            )
        else:
            owner = None
        if (
            owner is None
            and not webhook
            and customer_id
            and event["type"] not in _CANCEL_EVENTS
        ):
            owner = await records.find_by_customer_data(
                provider, "customerId", customer_id
            )
        if owner:
            await self._apply_notification(
                selected,
                plans,
                records,
                owner["userId"],
                event["type"],
                subscription,
                transaction_id,
                webhook=webhook,
            )
        return PlainTextResponse("OK")

    async def _apply_notification(
        self,
        provider: PaymentProvider,
        plans: PlanService,
        records: PaymentRecordService,
        user_id: str,
        event_type: str,
        subscription: Mapping[str, object],
        transaction_id: str | None,
        *,
        webhook: bool,
    ) -> None:
        name = provider.provider_name
        cancel = event_type in _CANCEL_EVENTS
        if not cancel and subscription.get("isActive") is False:
            return
        status = _text(subscription.get("status"))
        if not cancel and status and not is_active_status(status):
            return
        if (
            not cancel
            and webhook
            and transaction_id
            and callable(verify := getattr(provider, "verify_subscription", None))
        ):
            # Refresh live state so an old valid delivery cannot restore a canceled subscription.
            verified = await verify(transaction_id)
            if not verified:
                return
            subscription = verified
        plan = self._plan_for_product(
            plans,
            name,
            _text(subscription.get("productId")),
            _text(subscription.get("priceId")),
        )
        if not cancel and not plan:
            return
        async with self.store.transaction():
            user = await self.store.find_one_for_update("users", id=user_id)
            if user is None:
                return
            previous = plans.find_plan(_text(user.get("planKey")) or "")
            if previous and previous["platformKey"] not in {"", name}:
                return
            latest = await records.find_by_user_id(user_id, name)
            renews_transaction = False
            if (
                transaction_id
                and latest
                and latest.get("transactionId") != transaction_id
            ):
                customer = _text(subscription.get("customerId"))
                original = _text(_data(latest.get("data")).get("customerId"))
                if cancel or webhook or not customer or customer != original:
                    return
                renews_transaction = True
            fields: dict[str, object] = {"updatedAt": datetime.now(UTC)}
            if cancel:
                fields.update(planKey="", planAutoRenews=False)
            elif plan is not None:
                try:
                    expiry = _expiry(subscription.get("expiresAt"))
                except ValueError:
                    return
                if expiry is not None and expiry <= datetime.now(UTC):
                    return
                fields.update(
                    planKey=plan["planKey"],
                    planAutoRenews=subscription.get("autoRenews") is True,
                )
                if expiry is not None:
                    fields["planExpiresAt"] = expiry
                if renews_transaction and transaction_id and latest:
                    try:
                        await records.store(
                            {
                                "userId": user_id,
                                "platformKey": name,
                                "transactionId": transaction_id,
                                "productId": _text(subscription.get("productId"))
                                or plan["platformProductId"],
                                "data": latest.get("data", {}),
                            }
                        )
                    except PaymentRecordConflictError:
                        owner = await records.find_by_transaction(name, transaction_id)
                        if not owner or owner["userId"] != user_id:
                            return
            await self.store.update("users", fields, id=user_id)
        self._invalidate(user_id)
