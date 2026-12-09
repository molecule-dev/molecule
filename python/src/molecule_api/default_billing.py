"""Default Stripe router used by the shared ASGI bond assembly."""

import logging
from collections.abc import Callable, Mapping, Sequence
from inspect import isawaitable
from typing import NotRequired, TypedDict

from fastapi import APIRouter, Request, Response

from molecule_api.billing_routes import ResolveUser
from molecule_api.bond import BondRegistry
from molecule_api.entitlements import Entitlements
from molecule_api.http import json_response
from molecule_api.i18n import I18n
from molecule_api.payments import Payments, Plan
from molecule_api.session import Sessions

_logger = logging.getLogger(__name__)
_MISSING = object()


class StripePrice(TypedDict, total=False):
    stripePriceId: str | None
    period: str
    price: str


class StripePricingTier(TypedDict):
    key: str
    name: NotRequired[str]
    prices: Sequence[StripePrice]


def _received_type(value: object) -> str:
    if value is _MISSING:
        return "undefined"
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    return "array" if isinstance(value, list) else "object"


def create_default_billing_router(
    bonds: BondRegistry,
    *,
    get_pricing_tiers: Callable[[], Sequence[StripePricingTier]],
    plan_keys: Mapping[str, str],
    resolve_user_id: ResolveUser | None = None,
) -> APIRouter:
    """Register monthly and yearly Stripe plans and mount the four default routes."""
    free_plan = plan_keys["free"]
    payments, i18n = Payments(bonds), I18n(bonds)
    entitlements: Entitlements[Mapping[str, object]] = Entitlements(bonds)
    router = APIRouter()

    def register_plans() -> None:
        catalog = bonds.get("plans")
        register = getattr(catalog, "register_local_plans", None)
        if not callable(register):
            register = getattr(catalog, "register_plans", None)
        if not callable(register):
            return
        try:
            plans: dict[str, Plan] = {}
            for tier in get_pricing_tiers():
                for price in tier["prices"]:
                    price_id = price.get("stripePriceId")
                    if not price_id:
                        continue
                    yearly = price.get("period") == "year"
                    suffix = "Yearly" if yearly else "Monthly"
                    plan_key = plan_keys.get(tier["key"] + suffix)
                    if not plan_key:
                        _logger.warning(
                            "No billing plan key for %s%s", tier["key"], suffix
                        )
                        continue
                    name = tier.get("name", tier["key"])
                    plans[plan_key] = {
                        "planKey": plan_key,
                        "platformKey": "stripe",
                        "platformProductId": "",
                        "platformPriceIds": [price_id],
                        "alias": "yearly" if yearly else "monthly",
                        "period": "year" if yearly else "month",
                        "price": price.get("price", ""),
                        "autoRenews": True,
                        "title": name,
                        "titleKey": "",
                        "description": name,
                        "descriptionKey": "",
                        "capabilities": {"premium": True},
                    }
            if plans:
                register(plans)
        except Exception as error:  # noqa: BLE001 - plan refresh must not take the router offline
            _logger.error("Could not register billing plans (%s)", type(error).__name__)

    async def user(request: Request) -> str | None:
        if resolve_user_id is not None:
            value = resolve_user_id(request)
            return await value if isawaitable(value) else value
        sessions = getattr(request.app.state, "sessions", None)
        return (
            await sessions.viewer(request) if isinstance(sessions, Sessions) else None
        )

    def error(
        status: int, key: str, fallback: str, values: Mapping[str, object] | None = None
    ) -> Response:
        return json_response(
            {"error": i18n.translate(key, values, default=fallback)}, status
        )

    def provider_unavailable() -> Response:
        return error(
            503,
            "billing.error.providerUnavailable",
            "Billing provider unavailable. Try again later.",
        )

    register_plans()

    @router.post("/checkout")
    async def checkout(request: Request) -> Response:
        try:
            body = await request.json()
        except (ValueError, RecursionError):
            body = _MISSING
        price_id = body.get("priceId", _MISSING) if isinstance(body, dict) else _MISSING
        if not isinstance(price_id, str) or not price_id:
            problem = {
                "field": "priceId",
                "code": "invalid_type",
                "message": f"Invalid input: expected string, received {_received_type(price_id)}",
            }
            if not isinstance(body, dict):
                problem.update(
                    field="",
                    message=f"Invalid input: expected object, received {_received_type(body)}",
                )
            elif price_id == "":
                problem.update(
                    code="too_small",
                    message="Too small: expected string to have >=1 characters",
                )
            return json_response(
                {
                    "error": i18n.translate(
                        "validation.failed", default="Validation failed"
                    ),
                    "errors": [problem],
                },
                400,
            )
        register_plans()
        user_id = await user(request)
        if not user_id:
            return error(401, "auth.unauthorized", "Unauthorized")
        if not any(
            price.get("stripePriceId") == price_id
            for tier in get_pricing_tiers()
            for price in tier["prices"]
        ):
            return error(
                400,
                "billing.error.unknownPriceId",
                'Unknown priceId "{{priceId}}".',
                {"priceId": price_id},
            )
        update = getattr(payments.get_provider("stripe"), "update_subscription", None)
        if not callable(update):
            return provider_unavailable()
        result = await update(user_id, price_id)
        if url := result.get("checkoutUrl"):
            return json_response({"checkoutUrl": url})
        if result.get("updated"):
            return json_response(
                {
                    **(
                        {"subscription": result["subscription"]}
                        if "subscription" in result
                        else {}
                    ),
                    "updated": True,
                }
            )
        return error(
            502,
            "billing.error.checkoutFailed",
            "Could not start checkout. Try again later.",
        )

    @router.post("/cancel")
    async def cancel(request: Request) -> Response:
        user_id = await user(request)
        if not user_id:
            return error(401, "auth.unauthorized", "Unauthorized")
        cancel_subscription = getattr(
            payments.get_provider("stripe"), "cancel_subscription", None
        )
        if not callable(cancel_subscription):
            return provider_unavailable()
        if not await cancel_subscription(user_id):
            return error(
                400, "billing.error.cancelFailed", "No active subscription to cancel."
            )
        return json_response({"canceled": True})

    @router.get("/status")
    async def status(request: Request) -> Response:
        user_id = await user(request)
        if not user_id:
            return error(401, "auth.unauthorized", "Unauthorized")
        tier = await entitlements.get_effective_tier(user_id)
        return json_response(
            {
                "planKey": tier.plan_key,
                "category": tier.category,
                "name": tier.name,
                "limits": tier.limits,
                "isFree": tier.plan_key == free_plan,
            }
        )

    @router.get("/tiers")
    async def tiers() -> Response:
        return json_response({"data": get_pricing_tiers()})

    return router
