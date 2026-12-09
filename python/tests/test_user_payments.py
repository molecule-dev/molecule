"""Run the optional User billing endpoints with signed local payment providers."""

from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from molecule_api.bonds.capture_payments import CapturePrice, PaymentsCapture
from molecule_api.entitlements import Entitlements
from molecule_api.project import from_environment
from molecule_api.server import PAYMENT, USER


@pytest.fixture
def payment_environment(monkeypatch):
    key = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", key)
    monkeypatch.setenv("JWT_PUBLIC_KEY", key)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    monkeypatch.setenv("PAYMENTS_BILLING_RETURN_PATH", "billing")
    monkeypatch.setenv("PAYMENT_NOTIFICATION_REQUIRE_SECRET", "true")
    secret = token_urlsafe(32)
    monkeypatch.setenv("PAYMENT_NOTIFICATION_SECRET", secret)


async def account(client, email):
    created = await client.post(
        "/api/users", json={"email": email, "password": "validpassword"}
    )
    assert created.status_code == 201
    response = created.json()
    return response["user"]["id"], {
        "Authorization": f"Bearer {response['accessToken']}"
    }


async def test_captured_checkout_claims_plan_and_refund_invalidates_cache(
    resource_database, payment_environment
):
    capture = PaymentsCapture(
        catalog={"price_team": CapturePrice("product_team", 1200)}
    )
    app = from_environment(
        resource_database,
        [USER, PAYMENT],
        named_providers={"payments": {"stripe": capture}},
    )
    plans = app.state.bonds.get("plans")
    monthly = plans.find_plan("stripeMonthly")
    plans.register_plans(
        {"team": {**monthly, "planKey": "team", "platformProductId": "price_team"}}
    )
    cache = Entitlements(app.state.bonds).get_plan_cache()
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.test"
        ) as client,
    ):
        member, auth = await account(client, "member@example.test")
        other, other_auth = await account(client, "other@example.test")
        assert await cache.get_cached_plan_key(member) is None
        url = f"/api/users/{member}"
        verify = f"{url}/verify-payment/stripe"
        notification = "/api/users/payment-notification/stripe"
        assert (
            await client.post(f"{url}/billing-portal/stripe", headers=other_auth)
        ).status_code == 401
        assert (
            await client.post(f"{url}/billing-portal/stripe", headers=auth)
        ).status_code == 404
        started = await client.patch(
            f"{url}/plan", headers=auth, json={"planKey": "team", "quantity": 5}
        )
        assert started.status_code == 201
        redirect = urlsplit(started.json()["checkoutUrl"])
        assert (redirect.netloc, redirect.path) == ("app.example.test", "/plan-updated")
        session = parse_qs(redirect.query)["sessionId"][0]
        transaction = capture.get_captured().checkouts[session].subscription_id
        assert capture.get_captured().subscriptions[transaction].quantity == 5
        assert (
            await client.get(verify, params={"subscriptionId": session})
        ).status_code == 401
        unbound = await client.get(
            verify, params={"subscriptionId": transaction}, headers=auth
        )
        assert (
            unbound.status_code == 403
            and unbound.json()["errorKey"]
            == "user.payment.subscriptionOwnershipMismatch"
        )
        first_claim = await client.post(
            f"/api/users/{other}/verify-payment/stripe",
            headers=other_auth,
            json={"subscriptionId": session},
        )
        assert first_claim.status_code == 403
        claimed = await client.get(
            verify, params={"subscriptionId": session}, headers=auth
        )
        assert claimed.status_code == 200
        assert claimed.json()["props"]["planKey"] == "team"
        assert await cache.get_cached_plan_key(member) == "team"
        repeated = await client.post(
            verify, headers=auth, json={"subscriptionId": transaction}
        )
        assert repeated.status_code == 200
        replay = await client.post(
            f"/api/users/{other}/verify-payment/stripe",
            headers=other_auth,
            json={"subscriptionId": session},
        )
        assert (
            replay.status_code == 403
            and replay.json()["errorKey"] == "user.payment.transactionAlreadyClaimed"
        )
        portal = await client.post(
            f"{url}/billing-portal/stripe",
            headers=auth,
            json={"returnPath": "//external.test"},
        )
        assert portal.status_code == 200
        assert portal.json()["url"] == "https://app.example.test/billing"
        assert portal.headers["cache-control"] == "no-store"
        old_event = capture.build_webhook_request(
            "customer.subscription.updated", subscription_id=transaction
        )
        capture.fail_renewal(transaction)
        failed = capture.build_webhook_request(
            "customer.subscription.updated", subscription_id=transaction
        )
        assert (
            await client.post(notification, content=failed.body, headers=failed.headers)
        ).status_code == 200
        assert (await client.get(url, headers=auth)).json()["props"][
            "planExpiresAt"
        ] == claimed.json()["props"]["planExpiresAt"]
        capture.refund(transaction)
        canceled = capture.build_webhook_request(
            "customer.subscription.deleted", subscription_id=transaction
        )
        invalid = await client.post(
            notification, content=canceled.body + b" ", headers=canceled.headers
        )
        assert invalid.status_code == 400
        assert await cache.get_cached_plan_key(member) == "team"
        assert (
            await client.post(
                notification, content=canceled.body, headers=canceled.headers
            )
        ).status_code == 200
        assert (
            await client.post(
                notification, content=old_event.body, headers=old_event.headers
            )
        ).status_code == 200
        assert await cache.get_cached_plan_key(member) == ""
        assert (
            await client.post(verify, headers=auth, json={"subscriptionId": session})
        ).status_code == 400


class StoreReceipt:
    provider_name = "apple"
    verify_flow = "receipt"
    notification_flow = "server-notification"

    def __init__(self):
        self.receipt = token_urlsafe(24)

    async def verify_receipt(self, receipt, product):
        if receipt != self.receipt or product != "molecule_monthly_early_adopter":
            return None
        return {
            "productId": product,
            "transactionId": "store-transaction",
            "expiresAt": (datetime.now(UTC) + timedelta(days=3)).isoformat(),
        }

    async def parse_notification(self, _body):
        return {"type": "revoked", "transactionId": "store-transaction"}


async def test_receipt_requires_a_provider_and_authenticates_notifications(
    resource_database, payment_environment, monkeypatch
):
    receipt = StoreReceipt()
    app = from_environment(
        resource_database,
        [USER, PAYMENT],
        named_providers={"payments": {"apple": receipt}},
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.test"
        ) as client,
    ):
        user, auth = await account(client, "store@example.test")
        target = f"/api/users/{user}"
        activation = await client.patch(
            f"{target}/plan", headers=auth, json={"planKey": "appleMonthly"}
        )
        assert activation.status_code == 400
        assert (
            activation.json()["errorKey"]
            == "user.error.subscriptionActivationRequiresVerification"
        )
        verify = f"{target}/verify-payment/apple"
        result = await client.post(
            verify,
            headers=auth,
            json={"receipt": receipt.receipt, "planKey": "appleMonthly"},
        )
        assert result.status_code == 200
        assert result.json()["props"]["planKey"] == "appleMonthly"
        notification = "/api/users/payment-notification/apple"
        forged = await client.post(notification, json={"type": "revoked"})
        assert forged.status_code == 401
        assert (await client.get(target, headers=auth)).json()["props"][
            "planKey"
        ] == "appleMonthly"
        key = token_urlsafe(32)
        monkeypatch.setenv("PAYMENT_NOTIFICATION_SECRET", key)
        valid = await client.post(
            notification,
            headers={"X-Payment-Notification-Secret": key},
            json={"type": "revoked"},
        )
        assert valid.status_code == 200
        assert (await client.get(target, headers=auth)).json()["props"]["planKey"] == ""
