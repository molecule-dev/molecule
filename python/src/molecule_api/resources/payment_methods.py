"""Owner-scoped saved cards and durable provider customer associations."""

import logging
from datetime import UTC, datetime
from hashlib import sha256
from math import ceil
from time import time
from uuid import uuid4

from fastapi import APIRouter, Request, Response

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.payments import (
    CreateSetupIntentParams,
    PaymentRecordService,
    Payments,
)
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.session import Sessions, resource_id

TABLE = "payment_methods"
PROVIDER = "stripe"
_CUSTOMERS = "payment_method_customers"
_log = logging.getLogger(__name__)


def _public(row: Row) -> Row:
    return {**row, "isDefault": bool(row["isDefault"])}


def _error(status: int, key: str, message: str) -> ApiError:
    return ApiError(status, f"paymentMethod.error.{key}", message)


class PaymentMethods:
    """Associate and manage payment instruments for one authenticated account."""

    def __init__(self, store: DataStore, bonds: BondRegistry) -> None:
        self.store = store
        self.bonds = bonds
        self.payments = Payments(bonds)

    async def _customer(self, user: str) -> str | None:
        row = await self.store.find_one(_CUSTOMERS, userId=user, provider=PROVIDER)
        if row:
            return row["customerId"]
        saved = await self.store.find_one(TABLE, userId=user, provider=PROVIDER)
        if saved and saved["providerCustomerId"]:
            return saved["providerCustomerId"]
        records = self.bonds.get("paymentRecords")
        if isinstance(records, PaymentRecordService):
            record = await records.find_by_user_id(user, PROVIDER)
            data = record.get("data") if record else None
            if isinstance(data, dict) and isinstance(data.get("customerId"), str):
                return data["customerId"] or None
        return None

    async def create_setup_intent(self, user: str) -> dict[str, str]:
        selected = self.payments.get_provider(PROVIDER)
        create = getattr(selected, "create_setup_intent", None)
        if not callable(create):
            raise _error(
                503,
                "setupIntentFailed",
                "A payment method setup provider is not configured.",
            )
        async with self.store.transaction():
            await self.store.lock_key(f"payment-methods:{user}")
            existing = await self._customer(user)
            key = sha256(
                f"payment-method-intent:{user}:{int(time()) // 300}".encode()
            ).hexdigest()
            params: CreateSetupIntentParams = {
                "metadata": {"userId": user},
                "idempotencyKey": key,
            }
            if existing:
                params["customerId"] = existing
            intent = await create(params)
            customer = intent.get("customerId")
            if (
                not customer
                or (existing and customer != existing)
                or not intent.get("clientSecret")
                or not intent.get("id")
            ):
                raise _error(
                    502,
                    "setupIntentFailed",
                    "The payment provider returned an invalid setup intent.",
                )
            stored = await self.store.create(
                _CUSTOMERS,
                {"userId": user, "provider": PROVIDER, "customerId": customer},
                unique=("userId", "provider"),
            )
            if stored["customerId"] != customer:
                raise _error(
                    409,
                    "setupIntentFailed",
                    "The payment provider customer has changed.",
                )
        return {
            "id": intent["id"],
            "clientSecret": intent["clientSecret"],
            "customerId": customer,
            "provider": PROVIDER,
        }

    async def attach_payment_method(self, user: str, provider_id: str) -> Row:
        """Attach the provider-confirmed card to the account that created the customer."""
        selected = self.payments.get_provider(PROVIDER)
        get_method = getattr(selected, "get_payment_method", None)
        if not callable(get_method):
            raise _error(
                503, "attachFailed", "A payment method provider is not configured."
            )
        async with self.store.transaction():
            await self.store.lock_key(f"payment-methods:{user}")
            customer = await self._customer(user)
            method = await get_method(provider_id)
            if (
                not customer
                or not method
                or method.get("id") != provider_id
                or method.get("customerId") != customer
            ):
                raise _error(404, "notFound", "Payment method not found.")
            first = not await self.store.find_one(TABLE, userId=user, provider=PROVIDER)
            row = await self.store.create(
                TABLE,
                {
                    "id": str(uuid4()),
                    "userId": user,
                    "provider": PROVIDER,
                    "providerCustomerId": customer,
                    "providerPaymentMethodId": provider_id,
                    "last4": method["last4"],
                    "brand": method["brand"],
                    "expMonth": method["expMonth"],
                    "expYear": method["expYear"],
                    "isDefault": first,
                    "createdAt": datetime.now(UTC),
                },
                unique=("providerPaymentMethodId",),
            )
            if row["userId"] != user:
                raise _error(404, "notFound", "Payment method not found.")
        return _public(row)

    async def list_payment_methods(self, user: str) -> list[Row]:
        rows = await self.store.find_many(
            TABLE, userId=user, order_by=(("createdAt", True), ("id", True)), limit=None
        )
        return [_public(row) for row in rows]

    async def _owned(self, method_id: str, user: str) -> Row | None:
        identifier = resource_id(method_id)
        if identifier is None:
            return None
        return await self.store.find_one(TABLE, id=identifier, userId=user)

    async def get_payment_method(self, method_id: str, user: str) -> Row | None:
        row = await self._owned(method_id, user)
        return _public(row) if row else None

    async def set_default_payment_method(self, user: str, method_id: str) -> Row | None:
        async with self.store.transaction():
            await self.store.lock_key(f"payment-methods:{user}")
            target = await self._owned(method_id, user)
            if target is None:
                return None
            if target["isDefault"]:
                return _public(target)
            await self.store.update(
                TABLE, {"isDefault": False}, userId=user, isDefault=True
            )
            updated = await self.store.update(
                TABLE, {"isDefault": True}, id=target["id"], userId=user
            )
            return _public(updated) if updated else None

    async def delete_payment_method(self, method_id: str, user: str) -> bool:
        async with self.store.transaction():
            await self.store.lock_key(f"payment-methods:{user}")
            row = await self._owned(method_id, user)
            if not row:
                return False
            selected = self.payments.get_provider(row["provider"])
            detach = getattr(selected, "detach_payment_method", None)
            if callable(detach):
                try:
                    if not await detach(row["providerPaymentMethodId"]):
                        _log.warning(
                            "The payment provider declined a stored card detach."
                        )
                except Exception as error:  # noqa: BLE001 - provider deletion is best effort
                    _log.warning(
                        "The payment provider could not detach a stored card (%s).",
                        type(error).__name__,
                    )
            await self.store.delete(TABLE, id=row["id"], userId=user)
        return True


class PaymentMethodRoutes:
    def __init__(
        self,
        service: PaymentMethods,
        sessions: Sessions,
        rate_limit: RateLimitProvider | None,
    ) -> None:
        self.service = service
        self.sessions = sessions
        self.rate_limit = rate_limit

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/me/payment-methods")
        router.add_api_route("/setup-intent", self.setup, methods=["POST"])
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{id}/default", self.set_default, methods=["PUT"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"])
        return router

    async def _user(self, request: Request) -> str:
        user = await self.sessions.viewer(request)
        if not user:
            raise _error(401, "unauthorized", "Unauthorized")
        return user

    async def setup(self, request: Request) -> Response:
        user = await self._user(request)
        headers = await self._setup_limit(user)
        response = json_response(await self.service.create_setup_intent(user), 201)
        response.headers["Cache-Control"] = "no-store"
        response.headers.update(headers)
        return response

    async def _setup_limit(self, user: str) -> dict[str, str]:
        if self.rate_limit is None:
            return {}
        try:
            result = await self.rate_limit.consume(
                f"resource:payment-method:setup-intent:actor:{user}"
            )
        except Exception as error:  # noqa: BLE001 - a failed optional rate limit leaves the resource reachable
            _log.warning(
                "The payment method rate limit could not be checked (%s).",
                type(error).__name__,
            )
            return {}
        headers = {
            "RateLimit-Limit": str(result.total),
            "RateLimit-Remaining": str(result.remaining),
            "RateLimit-Reset": str(ceil(result.reset_at.timestamp())),
        }
        if not result.allowed:
            headers["Retry-After"] = str(result.retry_after or 1)
            raise ApiError(
                429,
                "rateLimit.error.tooManyRequests",
                "Too many requests. Please try again later.",
                headers=headers,
            )
        return headers

    async def list(self, request: Request) -> Response:
        return json_response(
            await self.service.list_payment_methods(await self._user(request))
        )

    async def set_default(self, request: Request, id: str) -> Response:
        method = await self.service.set_default_payment_method(
            await self._user(request), id
        )
        if method is None:
            raise _error(404, "notFound", "Payment method not found")
        return json_response(method)

    async def delete(self, request: Request, id: str) -> Response:
        if not await self.service.delete_payment_method(id, await self._user(request)):
            raise _error(404, "notFound", "Payment method not found")
        return Response(status_code=204)
