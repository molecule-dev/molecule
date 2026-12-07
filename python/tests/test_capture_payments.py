"""Exercise the local payment provider and TypeScript webhook interoperability."""

import json
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from secrets import token_urlsafe
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI, Request

from molecule_api.bonds.capture_payments import (
    CapturePrice,
    PaymentsCapture,
    PaymentsCaptureError,
)
from molecule_api.bonds.stripe_webhooks import (
    SIGNATURE_HEADER,
    sign_webhook,
    verify_webhook,
)


def checkout_id(result):
    return parse_qs(urlsplit(result["checkoutUrl"]).query)["sessionId"][0]


async def test_checkout_decline_retry_change_cancel_and_expiration(monkeypatch):
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    epoch = datetime(2026, 1, 25, tzinfo=UTC).timestamp()
    capture = PaymentsCapture(
        clock=lambda: epoch,
        auto_complete_checkout=False,
        strict_catalog=True,
        catalog={
            "price_a": CapturePrice("product_a", 1000),
            "price_b": CapturePrice("product_b", 2000, interval="week"),
        },
    )
    assert await capture.update_subscription("user", "unknown") == {"updated": False}
    assert await capture.create_portal_session("user") is None
    requested = await capture.update_subscription("user", "price_a", quantity=4)
    assert await capture.update_subscription("user", "price_a", quantity=4) == requested
    identifier = checkout_id(requested)
    assert await capture.verify_subscription(identifier) is None
    assert capture.complete_checkout(identifier, outcome="declined").status == "expired"
    assert await capture.verify_subscription(identifier) is None
    with pytest.raises(PaymentsCaptureError) as failure:
        capture.complete_checkout(identifier)
    assert failure.value.status == 409
    requested = await capture.update_subscription("user", "price_a", quantity=4)
    paid = capture.complete_checkout(checkout_id(requested))
    assert paid.status == "complete"
    subscription = await capture.verify_subscription(paid.id)
    assert subscription and subscription["transactionId"] == paid.subscription_id
    assert (
        subscription["priceId"] == "price_a"
        and subscription["productId"] == "product_a"
    )
    assert subscription["data"]["viaCheckoutSession"]
    assert subscription["expiresAt"] == "2026-02-25T00:00:00.000Z"
    upgraded = await capture.update_subscription("user", "price_b", quantity=10)
    assert upgraded["subscription"]["expiresAt"] == subscription["expiresAt"]
    updated = await capture.verify_subscription(paid.subscription_id)
    assert updated and updated["priceId"] == "price_b"
    assert capture.get_captured().subscriptions[paid.subscription_id].quantity == 10
    assert (await capture.create_portal_session("user"))[
        "url"
    ] == "https://app.example.test"
    assert await capture.cancel_subscription("user")
    assert (await capture.verify_subscription(paid.id))["autoRenews"] is False
    epoch = datetime.fromisoformat(subscription["expiresAt"]).timestamp()
    assert await capture.verify_subscription(paid.id) is None
    assert not await capture.cancel_subscription("user")


async def test_failed_renewal_and_refund_withhold_entitlement():
    current = datetime(2026, 2, 1, tzinfo=UTC).timestamp()
    capture = PaymentsCapture(
        clock=lambda: current,
        catalog={"weekly": CapturePrice("product", 1700, "eur", "week")},
    )
    checkout = checkout_id(
        await capture.update_subscription("account", "weekly", quantity=2)
    )
    verified = await capture.verify_subscription(checkout)
    assert verified is not None
    subscription_id = verified["transactionId"]
    failed = capture.fail_renewal(subscription_id)
    assert failed.status == "past_due"
    assert await capture.verify_subscription(checkout) is None
    assert await capture.update_subscription("account", "higher") == {"updated": False}
    assert capture.renew_subscription(subscription_id).status == "active"
    assert await capture.verify_subscription(checkout) is not None
    result = capture.refund(subscription_id, reason="test")
    assert result["amount"] == 3400
    assert result["currency"] == "eur"
    assert await capture.verify_subscription(checkout) is None
    with pytest.raises(PaymentsCaptureError, match="cannot renew"):
        capture.renew_subscription(subscription_id)
    assert PaymentsCapture().get_captured().refunds == []
    capture.clear()
    assert capture.get_captured().refunds == []


async def test_setup_intent_idempotency_privacy_and_card_detach():
    capture = PaymentsCapture()
    params = {"metadata": {"userId": "owner"}, "idempotencyKey": "test-retry"}
    intent = await capture.create_setup_intent(params)
    repeated = await capture.create_setup_intent(params)
    assert intent["id"] == repeated["id"]
    assert intent["customerId"] == repeated["customerId"]
    assert bool(intent["clientSecret"] == repeated["clientSecret"])
    with pytest.raises(PaymentsCaptureError, match="retry parameters"):
        await capture.create_setup_intent(
            {**params, "metadata": {"userId": "different"}}
        )
    captured = capture.confirm_setup_intent(intent["id"], last4="8080", exp_month=8)
    identifier = captured.details["id"]
    card = await capture.get_payment_method(identifier)
    assert card and card["last4"] == "8080" and card["expMonth"] == 8
    assert await capture.detach_payment_method(identifier)
    assert not await capture.detach_payment_method(identifier)
    assert capture.get_captured().payment_methods[identifier].customer_id is None
    assert bool(intent["clientSecret"] not in repr(capture.get_captured()))
    assert bool(
        intent["clientSecret"] not in repr(capture.get_captured().setup_intents)
    )
    with pytest.raises(PaymentsCaptureError, match="already completed"):
        capture.confirm_setup_intent(intent["id"])
    with pytest.raises(PaymentsCaptureError) as failure:
        await capture.verify_receipt(token_urlsafe(16), "product")
    assert failure.value.status == 501
    capture.ledger.clear()
    fresh = await capture.create_setup_intent(params)
    assert fresh["id"] == intent["id"]
    assert bool(fresh["clientSecret"] != intent["clientSecret"])


async def test_raw_webhook_and_stripe_normalization():
    now = 1_760_000_000
    secret = token_urlsafe(32)
    capture = PaymentsCapture(clock=lambda: now, webhook_secret=secret)
    checkout = checkout_id(await capture.update_subscription("owner", "price"))
    verified = await capture.verify_subscription(checkout)
    subscription_id = verified["transactionId"]
    capture.fail_renewal(subscription_id)
    event = capture.build_webhook_request(
        "customer.subscription.updated", subscription_id=subscription_id
    )
    assert bool(event.headers[SIGNATURE_HEADER] not in repr(event))
    app = FastAPI()

    @app.post("/webhook")
    async def webhook(request: Request):
        return await capture.handle_webhook_event(request)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        result = await client.post(
            "/webhook", content=event.body, headers=event.headers
        )
        assert result.json()["type"] == "renewed"
        assert result.json()["subscription"]["status"] == "past_due"
        assert result.json()["subscription"]["isActive"] is False
        changed = await client.post(
            "/webhook", content=event.body + b" ", headers=event.headers
        )
        assert changed.json() is None
        stale = capture.build_webhook_request(
            "customer.subscription.updated",
            subscription_id=subscription_id,
            signed_at_ms=(now - 301) * 1000,
        )
        assert (
            await client.post("/webhook", content=stale.body, headers=stale.headers)
        ).json() is None
        malformed = b"{broken json"
        assert (
            await client.post(
                "/webhook",
                content=malformed,
                headers={SIGNATURE_HEADER: sign_webhook(malformed, secret, now)},
            )
        ).json() is None
    assert [
        delivery["verified"] for delivery in capture.get_captured().webhook_deliveries
    ] == [True, False, False, False]


def test_signatures_interoperate_with_original_typescript_capture():
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/payments/capture/src/webhook.ts"
    )
    if node is None or not source.is_file():
        pytest.skip(
            "Node and the TypeScript capture source are required for interoperability"
        )
    timestamp = 1_760_000_000
    secret = token_urlsafe(32)
    payload = '{"type":"custom.test","value":"Õun"}'
    from_python = sign_webhook(payload.encode(), secret, timestamp)
    source_url = json.dumps(source.as_uri())
    script = f"""
import {{ readFileSync }} from 'node:fs'
import {{ signCaptureWebhookPayload, verifyCaptureWebhookSignature }} from {source_url}
const {{ payload, secret, timestamp, fromPython }} = JSON.parse(readFileSync(0, 'utf8'))
if (!verifyCaptureWebhookSignature(payload, fromPython, secret, {{ now: timestamp * 1000 }})) process.exit(1)
process.stdout.write(signCaptureWebhookPayload(payload, secret, timestamp))
"""
    result = subprocess.run(
        [node, "--experimental-strip-types", "--input-type=module", "--eval", script],
        input=json.dumps(
            {
                "payload": payload,
                "secret": secret,
                "timestamp": timestamp,
                "fromPython": from_python,
            }
        ),
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        check=False,
        timeout=10,
    )
    assert result.returncode == 0
    assert verify_webhook(payload.encode(), result.stdout, secret, now=timestamp)
    assert not verify_webhook(
        payload.encode() + b" ", result.stdout, secret, now=timestamp
    )
