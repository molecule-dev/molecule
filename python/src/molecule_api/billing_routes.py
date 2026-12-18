"""FastAPI billing routes with the Molecule pricing and subscription wire contract."""

import logging
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from inspect import isawaitable
from typing import Literal, NotRequired, TypedDict

from fastapi import APIRouter, Request, Response

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore
from molecule_api.http import ApiError, json_response
from molecule_api.js_values import js_string
from molecule_api.payments import (
    STRIPE_SECRET_KEY_DEFINITION,
    PaymentProvider,
    Payments,
    Plan,
    resolve_app_origin,
    resolve_billing_portal_return_url,
)
from molecule_api.secrets import Secrets
from molecule_api.session import Sessions

type Period = Literal["month", "year"]
type ResolveUser = Callable[[Request], str | None | Awaitable[str | None]]
_logger = logging.getLogger(__name__)
BILLING_ROUTES_SECRET_DEFINITIONS = (STRIPE_SECRET_KEY_DEFINITION,)


class PricingPrice(TypedDict):
    period: Period
    price: str
    stripePriceId: str | None
    savings: NotRequired[str]


class PricingTier(TypedDict):
    key: str
    name: str
    description: NotRequired[str]
    features: NotRequired[Sequence[str]]
    prices: Sequence[PricingPrice]
    limits: Mapping[str, object]


class BillingStatus(TypedDict):
    planKey: str
    category: str
    name: str
    limits: Mapping[str, object]
    isFree: bool


@dataclass(frozen=True)
class TierDef:
    id: str
    name: str
    features: Sequence[str] = ()
    price_monthly: int | None = None
    price_yearly: int | None = None
    limits: Mapping[str, object] = field(default_factory=dict)
    stripe_price_id: str | None = None
    description: str | None = None

    def price(self) -> tuple[Period, int]:
        if self.price_monthly is None and self.price_yearly is not None:
            return "year", self.price_yearly
        return "month", self.price_monthly or 0

    def is_free(self) -> bool:
        return (self.price_monthly or 0) <= 0 and (self.price_yearly or 0) <= 0


class TierAccessors:
    def __init__(self, tiers: Sequence[TierDef]) -> None:
        if not tiers:
            raise ValueError("At least one billing tier is required")
        self._tiers = tuple(tiers)
        self._by_id: dict[str, TierDef] = {}
        self._rank: dict[str, int] = {}
        for index, tier in enumerate(tiers):
            if tier.id in self._by_id:
                raise ValueError(f"Duplicate billing tier id {tier.id!r}")
            self._by_id[tier.id] = tier
            self._rank[tier.id] = index

    def get_pricing_tiers(self) -> Sequence[TierDef]:
        return self._tiers

    def get_tier_by_id(self, identifier: str) -> TierDef | None:
        return self._by_id.get(identifier)

    def require_tier(self, identifier: str) -> TierDef:
        if (tier := self.get_tier_by_id(identifier)) is None:
            raise LookupError(f"Unknown billing tier id {identifier!r}")
        return tier

    def tier_at_least(self, identifier: str, minimum: str) -> bool:
        return (
            identifier in self._rank
            and minimum in self._rank
            and self._rank[identifier] >= self._rank[minimum]
        )


def define_tiers(tiers: Sequence[TierDef]) -> TierAccessors:
    return TierAccessors(tiers)


@dataclass(frozen=True)
class BillingRoutesOptions:
    tiers: TierAccessors = field(
        default_factory=lambda: define_tiers((TierDef("free", "Free"),))
    )
    provider: PaymentProvider | None = None
    provider_name: str | None = None
    resolve_user_id: ResolveUser | None = None
    get_pricing_tiers: Callable[[], Sequence[PricingTier]] | None = None
    format_price: Callable[[int, Period], str] | None = None
    resolve_status: (
        Callable[[str, Request], BillingStatus | None | Awaitable[BillingStatus | None]]
        | None
    ) = None


def _format_price(amount_minor: int, period: Period) -> str:
    cents = abs(amount_minor)
    sign = "-" if amount_minor < 0 else ""
    amount = f"${sign}{cents // 100}"
    if cents % 100:
        amount += f".{cents % 100:02d}"
    return amount + ({"month": "/mo", "year": "/yr"}[period] if cents else "")


def _request_error(status: int, code: str, message: str) -> Response:
    response = json_response({"code": code, "message": message}, status)
    response.headers["Cache-Control"] = "no-store"
    return response


def _billing_response(data: object) -> Response:
    response = json_response(data)
    response.headers["Cache-Control"] = "no-store"
    return response


def _provider_error(error: Exception, code: str, message: str) -> Response:
    if isinstance(error, ApiError) and error.key == "config.notConfigured":
        return _request_error(error.status, error.key, str(error))
    _logger.warning("Billing request failed (%s, %s).", code, type(error).__name__)
    return _request_error(502, code, message)


def _unavailable() -> Response:
    return _request_error(
        503,
        "billing.providerUnavailable",
        "Billing provider unavailable. Try again later.",
    )


def _unauthorized() -> Response:
    return _request_error(401, "auth.unauthorized", "Authentication required.")


async def _body(request: Request) -> Mapping[str, object]:
    try:
        data = await request.json()
    except (ValueError, RecursionError):
        return {}
    return data if isinstance(data, Mapping) else {}


def _tier_status(tier: TierDef) -> BillingStatus:
    free = tier.is_free()
    return {
        "planKey": tier.id,
        "category": "free" if free else tier.id,
        "name": tier.name,
        "limits": tier.limits,
        "isFree": free,
    }


def _active(expires_at: object) -> bool:
    if expires_at is None:
        return True
    try:
        at = (
            expires_at
            if isinstance(expires_at, datetime)
            else datetime.fromisoformat(str(expires_at))
        )
    except ValueError:
        return False
    return (at if at.tzinfo is not None else at.replace(tzinfo=UTC)) > datetime.now(UTC)


class BillingRoutes:
    def __init__(
        self,
        options: BillingRoutesOptions,
        bonds: BondRegistry,
        store: DataStore | None,
    ) -> None:
        self.options = options
        self.bonds = bonds
        self.store = store
        self.payments = Payments(bonds)
        self._register_plans()
        if options.get_pricing_tiers is None:
            paid = [
                tier for tier in options.tiers.get_pricing_tiers() if not tier.is_free()
            ]
            if paid and all(not tier.stripe_price_id for tier in paid):
                _logger.warning(
                    "No paid billing tier has a stripePriceId, so the catalogue cannot start a checkout."
                )

    def _provider(self) -> tuple[str, PaymentProvider] | None:
        name = self.options.provider_name
        if self.options.provider is not None:
            return name or "stripe", self.options.provider
        if name:
            provider = self.payments.get_provider(name)
            return (name, provider) if provider is not None else None
        providers = self.payments.get_providers()
        capable = {
            key: provider
            for key, provider in providers.items()
            if callable(getattr(provider, "update_subscription", None))
        }
        for choices in (capable, providers):
            if len(choices) == 1:
                return next(iter(choices.items()))
            if "stripe" in choices:
                return "stripe", choices["stripe"]
        return None

    def _method(self, name: str) -> Callable | None:
        selected = self._provider()
        method = getattr(selected[1], name, None) if selected else None
        return method if callable(method) else None

    def _register_plans(self) -> None:
        register = getattr(self.bonds.get("plans"), "register_plans", None)
        if not callable(register):
            return
        selected = self._provider()
        plans: dict[str, Plan] = {}
        for tier in self.options.tiers.get_pricing_tiers():
            if price_id := tier.stripe_price_id:
                price = tier.price()[1]
                period = (
                    "year" if tier.price_yearly and not tier.price_monthly else "month"
                )
                plans[tier.id] = {
                    "planKey": tier.id,
                    "platformKey": selected[0] if selected else "stripe",
                    "platformProductId": price_id,
                    "platformPriceIds": [price_id],
                    "alias": tier.id,
                    "period": period,
                    "price": "$" + js_string(price / 100),
                    "autoRenews": price > 0,
                    "title": tier.name,
                    "description": (
                        tier.description
                        if tier.description is not None
                        else ", ".join(tier.features)
                    ),
                    "capabilities": {"premium": price > 0},
                }
        try:
            register(plans)
        except Exception as error:  # noqa: BLE001 - custom catalog failures are diagnostic at startup
            _logger.warning(
                "Billing could not register pricing tiers (%s).", type(error).__name__
            )

    async def _user(self, request: Request) -> str | None:
        if self.options.resolve_user_id is not None:
            user_id = self.options.resolve_user_id(request)
            return await user_id if isawaitable(user_id) else user_id
        sessions = getattr(request.app.state, "sessions", None)
        return (
            await sessions.viewer(request) if isinstance(sessions, Sessions) else None
        )

    def tiers(self) -> Response:
        purchasable = self._method("update_subscription") is not None
        custom = self.options.get_pricing_tiers
        if custom is not None:
            entries = custom()
            if not purchasable:
                entries = [
                    {
                        **entry,
                        "prices": [
                            {**price, "stripePriceId": None}
                            for price in entry["prices"]
                        ],
                    }
                    for entry in entries
                ]
        else:
            format_price = self.options.format_price or _format_price
            entries = []
            for tier in self.options.tiers.get_pricing_tiers():
                period, amount = tier.price()
                entry: PricingTier = {
                    "key": tier.id,
                    "name": tier.name,
                    "prices": [
                        {
                            "period": period,
                            "price": format_price(amount, period),
                            "stripePriceId": tier.stripe_price_id
                            if purchasable
                            else None,
                        }
                    ],
                    "limits": tier.limits,
                }
                if tier.description:
                    entry["description"] = tier.description
                if tier.features:
                    entry["features"] = list(tier.features)
                entries.append(entry)
        return json_response({"data": entries})

    async def checkout(self, request: Request) -> Response:
        user_id = await self._user(request)
        if not user_id:
            return _unauthorized()
        price_id = (await _body(request)).get("priceId")
        if not isinstance(price_id, str) or not price_id:
            return _request_error(
                400, "billing.invalidPriceId", "Body must include a non-empty priceId."
            )
        if not any(
            tier.stripe_price_id == price_id
            for tier in self.options.tiers.get_pricing_tiers()
        ):
            return _request_error(400, "billing.unknownPriceId", "Unknown priceId.")
        update = self._method("update_subscription")
        if update is None:
            return _unavailable()
        message = "Could not start checkout. Try again later."
        try:
            result = await update(user_id, price_id)
            if url := result.get("checkoutUrl"):
                return _billing_response({"checkoutUrl": url})
            if result.get("updated"):
                return _billing_response(
                    {
                        key: result[key]
                        for key in ("updated", "subscription")
                        if key in result
                    }
                )
        except Exception as error:  # noqa: BLE001 - map provider failures to the route contract
            return _provider_error(error, "billing.checkoutFailed", message)
        return _request_error(502, "billing.checkoutFailed", message)

    async def cancel(self, request: Request) -> Response:
        user_id = await self._user(request)
        if not user_id:
            return _unauthorized()
        cancel = self._method("cancel_subscription")
        if cancel is None:
            return _unavailable()
        message = "No active subscription to cancel."
        try:
            if await cancel(user_id):
                return _billing_response({"canceled": True})
        except Exception as error:  # noqa: BLE001 - map provider failures to the route contract
            return _provider_error(error, "billing.cancelFailed", message)
        return _request_error(400, "billing.cancelFailed", message)

    async def portal(self, request: Request) -> Response:
        user_id = await self._user(request)
        if not user_id:
            return _unauthorized()
        selected = self._provider()
        if selected is None:
            return _unavailable()
        portal = getattr(selected[1], "create_portal_session", None)
        if not callable(portal):
            return _request_error(
                501,
                "billing.portalNotSupported",
                "The configured billing provider does not support customer-portal sessions.",
            )
        body = await _body(request)
        message = "Could not create customer-portal session. Try again later."
        try:
            origin = resolve_app_origin().app_origin
            path, url = body.get("returnPath"), body.get("returnUrl")
            if not isinstance(path, str):
                path = (
                    url[len(origin) :]
                    if isinstance(url, str) and url.startswith(origin + "/")
                    else None
                )
            return_url = resolve_billing_portal_return_url(
                path, env={"APP_ORIGIN": origin}
            )
            result = await portal(user_id, return_url=return_url)
            if result and result.get("url"):
                return _billing_response({"url": result["url"]})
        except Exception as error:  # noqa: BLE001 - map provider failures to the route contract
            return _provider_error(error, "billing.portalFailed", message)
        return _request_error(502, "billing.portalFailed", message)

    async def _stored_status(self, user_id: str) -> BillingStatus:
        tiers = self.options.tiers
        default = tiers.get_pricing_tiers()[0]
        row = (
            await self.store.find_one("users", id=user_id)
            if self.store is not None
            else None
        )
        if not row or not _active(row.get("planExpiresAt")):
            return _tier_status(default)
        key = row.get("planKey")
        if not isinstance(key, str) or not key:
            return _tier_status(default)
        if (tier := tiers.get_tier_by_id(key)) is not None:
            return _tier_status(tier)
        find = getattr(self.bonds.get("plans"), "find_plan", None)
        if callable(find) and (plan := find(key)):
            free = not plan.get("capabilities", {}).get("premium")
            return {
                "planKey": key,
                "name": plan.get("title", key),
                "category": "free" if free else key,
                "limits": {},
                "isFree": free,
            }
        return _tier_status(default)

    async def status(self, request: Request) -> Response:
        user_id = await self._user(request)
        if not user_id:
            return _unauthorized()
        try:
            if self.options.resolve_status is not None:
                status = self.options.resolve_status(user_id, request)
                resolved = await status if isawaitable(status) else status
                if resolved is not None:
                    return _billing_response(resolved)
            return _billing_response(await self._stored_status(user_id))
        except Exception as error:  # noqa: BLE001 - map datastore and resolver failures to the route contract
            _logger.warning("Billing status failed (%s).", type(error).__name__)
            return _request_error(
                502,
                "billing.statusFailed",
                "Could not load billing status. Try again later.",
            )


def create_billing_routes(
    options: BillingRoutesOptions,
    bonds: BondRegistry,
    store: DataStore | None = None,
) -> APIRouter:
    secrets = Secrets(bonds)
    for definition in BILLING_ROUTES_SECRET_DEFINITIONS:
        if secrets.get_secret_definition(definition.key) is None:
            secrets.register_secret(definition)
    routes = BillingRoutes(options, bonds, store)
    router = APIRouter()
    router.add_api_route("/tiers", routes.tiers, methods=["GET"])
    router.add_api_route("/status", routes.status, methods=["GET"])
    router.add_api_route("/checkout", routes.checkout, methods=["POST"])
    router.add_api_route("/cancel", routes.cancel, methods=["POST"])
    router.add_api_route("/portal", routes.portal, methods=["POST"])
    return router
