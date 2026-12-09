"""Portable payment verification, subscription, and checkout contracts."""

import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Literal, NotRequired, Protocol, TypedDict, runtime_checkable
from urllib.parse import quote, unquote, urlsplit

from molecule_api.bond import BondRegistry
from molecule_api.config import parse_config_number
from molecule_api.http import ApiError
from molecule_api.secrets import SecretDefinition

BOND_TYPE = "payments"
STRIPE_SECRET_KEY_DEFINITION = SecretDefinition(
    "STRIPE_SECRET_KEY",
    "Stripe secret key — Stripe Dashboard → Developers → API keys; "
    "use the sk_test_ key in test mode, sk_live_ in production.",
    help_url="https://dashboard.stripe.com/apikeys",
    example="sk_test_...",
)
DEFAULT_PLAN_UPDATED_PATH = "/plan-updated"
_CHECKOUT_TOKEN = re.compile(r"[A-Za-z0-9._{}-]+")
type PaymentProviderName = str
type PaymentProviderType = PaymentProviderName
type SubscriptionStatus = Literal[
    "active",
    "canceled",
    "expired",
    "past_due",
    "trialing",
    "paused",
    "pending",
    "unknown",
]
type PaymentVerifyFlow = Literal["subscription", "receipt"]
type PaymentNotificationFlow = Literal["webhook", "server-notification"]


class NormalizedSubscription(TypedDict):
    provider: PaymentProviderName
    subscriptionId: str
    productId: str
    status: SubscriptionStatus
    isActive: bool
    currentPeriodStart: NotRequired[int]
    currentPeriodEnd: NotRequired[int]
    willRenew: NotRequired[bool]
    canceledAt: NotRequired[int]
    rawData: object


class NormalizedPurchase(TypedDict):
    provider: PaymentProviderName
    purchaseId: str
    productId: str
    isValid: bool
    purchaseDate: int
    rawData: object


class SubscriptionVerifier(Protocol):
    """Legacy application service for subscriptions keyed by product and token."""

    async def verify_subscription(
        self, product_id: str, token: str
    ) -> NormalizedSubscription | None: ...


class PurchaseVerifier(Protocol):
    """Legacy application service for purchases keyed by product and token."""

    async def verify_purchase(
        self, product_id: str, token: str
    ) -> NormalizedPurchase | None: ...


class VerifiedSubscription(TypedDict):
    productId: str
    priceId: NotRequired[str]
    transactionId: NotRequired[str]
    expiresAt: NotRequired[str]
    autoRenews: NotRequired[bool]
    data: NotRequired[object]


class WebhookSubscription(TypedDict, total=False):
    customerId: str
    transactionId: str
    productId: str
    priceId: str
    expiresAt: str
    autoRenews: bool
    status: SubscriptionStatus
    isActive: bool


class WebhookEvent(TypedDict):
    type: str
    subscription: NotRequired[WebhookSubscription]


class ParsedNotification(TypedDict):
    type: str
    transactionId: NotRequired[str]
    customerId: NotRequired[str]
    productId: NotRequired[str]
    expiresAt: NotRequired[str]
    autoRenews: NotRequired[bool]


class SubscriptionPeriod(TypedDict, total=False):
    expiresAt: str
    autoRenews: bool


class SubscriptionUpdateResult(TypedDict):
    updated: bool
    checkoutUrl: NotRequired[str]
    subscription: NotRequired[SubscriptionPeriod]


class CreateSetupIntentParams(TypedDict, total=False):
    customerId: str
    metadata: Mapping[str, str]
    idempotencyKey: str


class SetupIntentResult(TypedDict):
    id: str
    clientSecret: str
    customerId: str


class ProviderPaymentMethod(TypedDict):
    id: str
    customerId: NotRequired[str]
    brand: str
    last4: str
    expMonth: int
    expYear: int


class Plan(TypedDict):
    planKey: str
    platformKey: str
    platformProductId: str
    platformPriceIds: NotRequired[Sequence[str]]
    alias: str
    period: str
    price: str
    autoRenews: NotRequired[bool]
    title: str
    titleKey: NotRequired[str]
    description: str
    descriptionKey: NotRequired[str]
    shortDescription: NotRequired[str]
    shortDescriptionKey: NotRequired[str]
    highlightedDescription: NotRequired[str]
    highlightedDescriptionKey: NotRequired[str]
    capabilities: Mapping[str, bool]


@runtime_checkable
class PlanService(Protocol):
    def find_plan(self, plan_key: str) -> Plan | None: ...
    def find_plan_by_product_id(self, product_id: str) -> Plan | None: ...
    def get_default_plan(self) -> Plan | None: ...
    def get_all_plans(self) -> Sequence[Plan]: ...


class PaymentRecord(TypedDict):
    userId: str
    platformKey: str
    transactionId: str
    productId: str
    data: object
    receipt: NotRequired[str]


class PaymentRecordOwner(TypedDict):
    userId: str


class StoredPayment(TypedDict):
    data: object
    transactionId: NotRequired[str]


@runtime_checkable
class PaymentRecordService(Protocol):
    async def store(self, record: PaymentRecord) -> None: ...
    async def find_by_transaction(
        self, platform_key: str, transaction_id: str
    ) -> PaymentRecordOwner | None: ...
    async def find_by_customer_data(
        self, platform_key: str, key: str, value: str
    ) -> PaymentRecordOwner | None: ...
    async def find_by_user_id(
        self, user_id: str, platform_key: str
    ) -> StoredPayment | None: ...
    async def delete_by_user_id(self, user_id: str) -> None: ...


@runtime_checkable
class PaymentProvider(Protocol):
    """A named provider may implement hosted, receipt, webhook, and saved-card operations."""

    @property
    def provider_name(self) -> PaymentProviderName: ...


class Payments:
    """The application's independently installed payment providers."""

    def __init__(self, bonds: BondRegistry) -> None:
        self.bonds = bonds

    def set_provider(self, provider: PaymentProvider) -> None:
        self.bonds.bond(BOND_TYPE, provider.provider_name, provider)

    def get_provider(self, name: str) -> PaymentProvider | None:
        provider = self.bonds.get(BOND_TYPE, name)
        return provider if isinstance(provider, PaymentProvider) else None

    def get_providers(self) -> Mapping[str, PaymentProvider]:
        return {
            name: provider
            for name, provider in self.bonds.get_all(BOND_TYPE).items()
            if isinstance(provider, PaymentProvider)
        }


@runtime_checkable
class PaymentBondsAware(Protocol):
    """A provider that needs the application's payment records or secret source."""

    def set_default_payment_bonds(self, bonds: BondRegistry) -> None: ...


def is_active_status(status: str) -> bool:
    """Only active and trialing subscriptions grant entitlement."""
    return status in {"active", "trialing"}


def is_config_not_configured_error(error: object) -> bool:
    if isinstance(error, ApiError):
        key, status = error.key, error.status
    elif isinstance(error, Mapping):
        key, status = error.get("errorKey"), error.get("statusCode")
    else:
        key = getattr(error, "errorKey", None)
        status = getattr(error, "statusCode", None)
    return key == "config.notConfigured" and type(status) in {int, float}


@dataclass(frozen=True)
class AppOrigin:
    app_origin: str
    using_fallback_origin: bool


@dataclass(frozen=True)
class CheckoutRedirectUrls:
    success_url: str
    cancel_url: str
    app_origin: str
    using_fallback_origin: bool


def _contains_unsafe_characters(value: str) -> bool:
    return "\\" in value or any(ord(char) < 32 or ord(char) == 127 for char in value)


def _configured_app_origin(value: str) -> str:
    origin = value.rstrip("/")
    try:
        parts = urlsplit(origin)
        port = parts.port
    except ValueError:
        raise ValueError(
            "APP_ORIGIN must be an absolute web origin for payments."
        ) from None
    if (
        _contains_unsafe_characters(value)
        or any(char.isspace() for char in origin)
        or parts.scheme not in {"https", "http"}
        or not parts.hostname
        or parts.username is not None
        or "%" in parts.netloc
        or parts.path
        or "?" in origin
        or "#" in origin
        or port == 0
    ):
        raise ValueError("APP_ORIGIN must be an absolute web origin for payments.")
    return origin


def resolve_app_origin(env: Mapping[str, str] | None = None) -> AppOrigin:
    settings = os.environ if env is None else env
    configured = settings.get("APP_ORIGIN") or settings.get("ORIGIN")
    if configured:
        return AppOrigin(_configured_app_origin(configured), False)
    configured_port = parse_config_number(settings.get("PORT", "4000"))
    port = 4000
    if (
        configured_port is not None
        and 1000 < configured_port <= 65535
        and configured_port.is_integer()
    ):
        port = int(configured_port)
    return AppOrigin(f"http://localhost:{port - 1000}", True)


def _path(value: str) -> bool:
    decoded = unquote(value)
    return (
        value.startswith("/")
        and not decoded.startswith("//")
        and not _contains_unsafe_characters(decoded)
    )


def _configured_path(value: str) -> str:
    if not value:
        return ""
    path = value if value.startswith("/") else "/" + value
    if not _path(path):
        raise ValueError("Payment redirect settings must use same-origin paths.")
    return path


def resolve_checkout_redirect_urls(
    provider: str,
    session_id_token: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> CheckoutRedirectUrls:
    settings = os.environ if env is None else env
    origin = resolve_app_origin(settings)
    success = _configured_path(
        settings.get("PAYMENTS_PLAN_UPDATED_PATH") or DEFAULT_PLAN_UPDATED_PATH
    )
    cancel = _configured_path(settings.get("PAYMENTS_CHECKOUT_CANCEL_PATH", ""))
    if "?" in success or "#" in success:
        raise ValueError("The checkout success route must contain only a path.")
    query = "?provider=" + quote(provider, safe="-_.!~*'()")
    if session_id_token:
        if not _CHECKOUT_TOKEN.fullmatch(session_id_token):
            raise ValueError("Invalid checkout session placeholder.")
        query += "&sessionId=" + session_id_token
    return CheckoutRedirectUrls(
        origin.app_origin + success + query,
        origin.app_origin + cancel,
        origin.app_origin,
        origin.using_fallback_origin,
    )


def resolve_billing_portal_return_url(
    return_path: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> str:
    settings = os.environ if env is None else env
    origin = resolve_app_origin(settings)
    path = (
        return_path
        if isinstance(return_path, str) and _path(return_path)
        else _configured_path(settings.get("PAYMENTS_BILLING_RETURN_PATH", ""))
    )
    return origin.app_origin + path
