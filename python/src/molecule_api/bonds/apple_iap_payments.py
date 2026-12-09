"""App Store receipts and server notifications for the named Apple payment bond."""

import os
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from time import time
from urllib.parse import urlsplit

import httpx
from cryptography import x509

from molecule_api.bond import BondRegistry
from molecule_api.bonds.apple_iap_signatures import (
    AppleSigningError,
    apple_signing_root,
    verify_apple_jws,
)
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload
from molecule_api.bonds.stripe_webhooks import period_iso
from molecule_api.http import ApiError
from molecule_api.payments import (
    NormalizedSubscription,
    ParsedNotification,
    VerifiedSubscription,
)
from molecule_api.secrets import SecretDefinition, Secrets

_PRODUCTION = "https://buy.itunes.apple.com/verifyReceipt"
_SANDBOX = "https://sandbox.itunes.apple.com/verifyReceipt"
_REVOKE = {"CANCEL", "REFUND", "REVOKE"}
_EXPIRE = {"DID_FAIL_TO_RENEW", "EXPIRED", "GRACE_PERIOD_EXPIRED"}
_RENEW = {
    "SUBSCRIBED",
    "DID_RENEW",
    "DID_CHANGE_RENEWAL_STATUS",
    "DID_CHANGE_RENEWAL_PREF",
    "OFFER_REDEEMED",
    "PRICE_INCREASE",
    "RENEWAL_EXTENDED",
    "REFUND_REVERSED",
    "INITIAL_BUY",
    "INTERACTIVE_RENEWAL",
    "DID_RECOVER",
    "PRICE_INCREASE_CONSENT",
}
_STATUS_DESCRIPTION = {
    21000: "The request to Apple was not a valid JSON POST (malformed request).",
    21002: "The receipt data was malformed or missing.",
    21003: "The receipt could not be authenticated — not a genuine App Store receipt.",
    21004: "The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong (App Store Connect → App Information → App-Specific Shared Secret).",
    21005: "Apple’s receipt server is temporarily unavailable — retry later.",
    21006: "The receipt is valid but the subscription has expired.",
    21007: "This is a SANDBOX receipt sent to the production endpoint (rejected unless APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only).",
    21008: "This is a PRODUCTION receipt sent to the sandbox endpoint.",
    21009: "Internal Apple data access error — retry later.",
    21010: "The user account cannot be found or has been deleted.",
}


class AppleReceiptError(RuntimeError):
    """The App Store did not accept the receipt or returned an invalid reply."""


def _object(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


def _timestamp(value: object) -> int | None:
    if type(value) is int:
        return value
    if (
        isinstance(value, str)
        and value.isascii()
        and value.isdigit()
        and len(value) <= 16
    ):
        return int(value)
    return None


def _endpoint(value: str) -> str:
    parts = urlsplit(value)
    if (
        not parts.hostname
        or parts.username is not None
        or parts.fragment
        or "\\" in value
        or any(char.isspace() for char in value)
        or (
            parts.scheme != "https"
            and not (
                parts.scheme == "http"
                and parts.hostname in {"127.0.0.1", "localhost", "::1"}
            )
        )
    ):
        raise ValueError(
            "Apple receipts require an HTTPS endpoint or an HTTP loopback endpoint."
        )
    return value


def describe_apple_status(status: int) -> str:
    return _STATUS_DESCRIPTION.get(status, "Unrecognized Apple verifyReceipt status.")


def latest_subscription(response: Mapping[str, object]) -> Mapping[str, object] | None:
    value = response.get("latest_receipt_info")
    if value is None:
        value = _object(response.get("receipt")).get("in_app")
    if not isinstance(value, list):
        return None
    latest, maximum = None, -1
    for entry in value:
        subscription = _object(entry)
        expiry = _timestamp(subscription.get("expires_date_ms"))
        if expiry is not None and expiry > maximum:
            latest, maximum = subscription, expiry
    return latest


def _refunded(subscription: Mapping[str, object]) -> bool:
    return bool(
        subscription.get("cancellation_date")
        or subscription.get("cancellation_date_ms")
    )


def get_auto_renew_status(response: Mapping[str, object], original: str) -> bool | None:
    pending = response.get("pending_renewal_info")
    if not isinstance(pending, list):
        return None
    for renewal in map(_object, pending):
        if renewal.get("original_transaction_id") == original:
            status = renewal.get("auto_renew_status")
            if status in ("1", "0", 1, 0):
                return status in ("1", 1)
    return None


def is_subscription_active(
    subscription: Mapping[str, object] | None, *, now: float | None = None
) -> bool:
    if subscription is None or _refunded(subscription):
        return False
    expiry = _timestamp(subscription.get("expires_date_ms"))
    return expiry is not None and expiry > (time() if now is None else now) * 1000


def normalize_subscription(
    subscription: Mapping[str, object],
    renewal_response: Mapping[str, object] | None = None,
    *,
    now: float | None = None,
) -> NormalizedSubscription:
    original = _text(subscription.get("original_transaction_id"))
    product = _text(subscription.get("product_id"))
    if original is None or product is None:
        raise ValueError(
            "An Apple subscription requires its transaction and product IDs"
        )
    active = is_subscription_active(subscription, now=now)
    renew = (
        get_auto_renew_status(renewal_response, original)
        if renewal_response is not None
        else None
    )
    result: NormalizedSubscription = {
        "provider": "apple",
        "subscriptionId": original,
        "productId": product,
        "status": "canceled"
        if _refunded(subscription)
        else (
            "expired"
            if not active
            else "trialing"
            if subscription.get("is_trial_period") == "true"
            else "active"
        ),
        "isActive": active,
        "currentPeriodEnd": _timestamp(subscription.get("expires_date_ms")) or 0,
        "willRenew": active if renew is None else renew,
        "rawData": subscription,
    }
    if (start := _timestamp(subscription.get("purchase_date_ms"))) is not None:
        result["currentPeriodStart"] = start
    if (canceled := _timestamp(subscription.get("cancellation_date_ms"))) is not None:
        result["canceledAt"] = canceled
    return result


def _notification_type(event: str) -> str:
    if event == "REFUND":
        return "refund"
    if event in _REVOKE:
        return "canceled"
    if event in _EXPIRE:
        return "expired"
    return "renewed" if event in _RENEW else event.lower()


class AppleIapPayments:
    provider_name = "apple"
    verify_flow = "receipt"
    notification_flow = "server-notification"
    secret_definitions = (
        SecretDefinition(
            "APPLE_SHARED_SECRET",
            "App-specific App Store receipt verification secret.",
            help_url="https://appstoreconnect.apple.com/",
        ),
        SecretDefinition(
            "APPLE_IAP_BUNDLE_ID",
            "App Store bundle ID — Required to accept signed App Store Server Notifications V2.",
            required=False,
        ),
    )

    def __init__(
        self,
        *,
        shared_secret: str | None = None,
        bundle_id: str | None = None,
        production_url: str | None = None,
        sandbox_url: str | None = None,
        allow_sandbox: bool | None = None,
        signing_root: x509.Certificate | None = None,
        bonds: BondRegistry | None = None,
        clock: Callable[[], float] = time,
        timeout: float = 15,
    ) -> None:
        self._secret = shared_secret
        self._bundle = bundle_id or os.getenv("APPLE_IAP_BUNDLE_ID")
        self._production = _endpoint(
            production_url or os.getenv("APPLE_IAP_PRODUCTION_URL") or _PRODUCTION
        )
        self._sandbox = _endpoint(
            sandbox_url or os.getenv("APPLE_IAP_SANDBOX_URL") or _SANDBOX
        )
        self._allow_sandbox = (
            allow_sandbox
            if allow_sandbox is not None
            else os.getenv("APPLE_ALLOW_SANDBOX_RECEIPTS", "") == "true"
        )
        self._signing_root = signing_root
        self._bonds = bonds
        self._clock = clock
        self._http = PrivateEndpoint(timeout)

    def set_default_payment_bonds(self, bonds: BondRegistry) -> None:
        if self._bonds is None:
            self._bonds = bonds

    async def verify_apple_receipt(
        self, receipt: str, *, sandbox: bool = False
    ) -> Mapping[str, object]:
        if sandbox and not self._allow_sandbox:
            raise AppleReceiptError("Apple sandbox receipts are disabled.")
        secrets = Secrets(self._bonds if self._bonds is not None else BondRegistry())
        key = self._secret or await secrets.get("APPLE_SHARED_SECRET")
        if not key:
            raise secrets.config_not_configured_error(
                "APPLE_SHARED_SECRET", "Apple receipt verification"
            )
        payload = encode_payload(
            {"receipt-data": receipt, "password": key, "exclude-old-transactions": True}
        )
        response = await self._receipt_request(
            self._sandbox if sandbox else self._production, payload
        )
        if response.get("status") == 21007 and not sandbox:
            if not self._allow_sandbox:
                raise AppleReceiptError("Apple sandbox receipts are disabled.")
            response = await self._receipt_request(self._sandbox, payload)
        if response.get("environment") == "Sandbox" and not self._allow_sandbox:
            raise AppleReceiptError("Apple sandbox receipts are disabled.")
        if (
            self._bundle
            and _object(response.get("receipt")).get("bundle_id") != self._bundle
        ):
            raise AppleReceiptError("Receipt belongs to another App Store bundle.")
        return response

    async def _receipt_request(
        self, endpoint: str, payload: bytes
    ) -> Mapping[str, object]:
        try:
            response = await self._http.post(endpoint, payload)
            if not response.is_success:
                raise AppleReceiptError(
                    f"Apple receipt verification returned HTTP {response.status_code}."
                )
            return _object(response.json())
        except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
            raise AppleReceiptError("Apple receipt verification failed.") from None

    async def verify_receipt(
        self, receipt: str, product_id: str
    ) -> VerifiedSubscription | None:
        try:
            response = await self.verify_apple_receipt(receipt)
        except AppleReceiptError:
            return None
        subscription = (
            latest_subscription(response) if response.get("status") == 0 else None
        )
        if (
            not subscription
            or subscription.get("product_id") != product_id
            or not is_subscription_active(subscription, now=self._clock())
        ):
            return None
        deadline = _timestamp(subscription.get("expires_date_ms"))
        original = _text(subscription.get("original_transaction_id"))
        if not original or deadline is None:
            return None
        verified: VerifiedSubscription = {
            "productId": product_id,
            "transactionId": original,
            "data": subscription,
            "autoRenews": get_auto_renew_status(response, original) is not False,
        }
        if expiry := period_iso(deadline / 1000):
            verified["expiresAt"] = expiry
        return verified

    def _signed(self, compact: str) -> Mapping[str, object]:
        if self._signing_root is None:
            self._signing_root = apple_signing_root()
        return verify_apple_jws(
            compact, self._signing_root, now=datetime.fromtimestamp(self._clock(), UTC)
        )

    def _signed_notification(self, signed_payload: str) -> ParsedNotification | None:
        outer = self._signed(signed_payload)
        event, app = _text(outer.get("notificationType")), _object(outer.get("data"))
        if (
            not event
            or event in {"TEST", "CONSUMPTION_REQUEST"}
            or not self._bundle
            or app.get("bundleId") != self._bundle
        ):
            return None
        environment = _text(app.get("environment"))
        if environment != "Production" and not (
            environment == "Sandbox" and self._allow_sandbox
        ):
            return None
        if not (compact := _text(app.get("signedTransactionInfo"))):
            return None
        transaction = self._signed(compact)
        if (
            transaction.get("bundleId") != self._bundle
            or transaction.get("environment") != environment
        ):
            return None
        original = _text(transaction.get("originalTransactionId")) or _text(
            transaction.get("transactionId")
        )
        product = _text(transaction.get("productId"))
        if not original or not product:
            return None
        expires = _timestamp(transaction.get("expiresDate"))
        if event in _RENEW and (
            expires is None
            or expires <= self._clock() * 1000
            or transaction.get("revocationDate")
        ):
            return None
        if event in _EXPIRE and expires is not None and expires > self._clock() * 1000:
            return None
        result: ParsedNotification = {
            "type": _notification_type(event),
            "transactionId": original,
            "productId": product,
        }
        if expires is not None and (iso := period_iso(expires / 1000)):
            result["expiresAt"] = iso
        if renewal := _text(app.get("signedRenewalInfo")):
            try:
                verified = self._signed(renewal)
                if verified.get("originalTransactionId") in (
                    None,
                    original,
                ) and verified.get("environment") in (None, environment):
                    renewal_status = verified.get("autoRenewStatus")
                    if type(renewal_status) is int and renewal_status in {0, 1}:
                        result["autoRenews"] = renewal_status == 1
            except AppleSigningError:
                pass
        return result

    async def parse_notification(self, payload: object) -> ParsedNotification | None:
        body = _object(payload)
        try:
            if signed := _text(body.get("signedPayload")):
                return self._signed_notification(signed)
            event = _text(body.get("notification_type"))
            receipt = _text(
                _object(body.get("unified_receipt")).get("latest_receipt")
            ) or _text(body.get("latest_receipt"))
            if not event or event in {"TEST", "CONSUMPTION_REQUEST"} or not receipt:
                return None
            response = await self.verify_apple_receipt(receipt)
            subscription = (
                latest_subscription(response) if response.get("status") == 0 else None
            )
            if not subscription:
                return None
            original, product = (
                _text(subscription.get("original_transaction_id")),
                _text(subscription.get("product_id")),
            )
            if not original or not product:
                return None
            expires = _timestamp(subscription.get("expires_date_ms"))
            active = is_subscription_active(subscription, now=self._clock())
            if (
                (event in _RENEW and not active)
                or (event in _EXPIRE and active)
                or (event in _REVOKE and not _refunded(subscription))
            ):
                return None
            result: ParsedNotification = {
                "type": _notification_type(event),
                "transactionId": original,
                "productId": product,
            }
            if expires is not None and (iso := period_iso(expires / 1000)):
                result["expiresAt"] = iso
            if (renewal := get_auto_renew_status(response, original)) is not None:
                result["autoRenews"] = renewal
            return result
        except (AppleReceiptError, AppleSigningError, ApiError):
            return None

    async def close(self) -> None:
        await self._http.close()
