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
    PaymentsCaptureLedger,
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


async def test_capture_contract_matches_original_provider(monkeypatch):
    node = shutil.which("node")
    api = Path(__file__).resolve().parents[2] / "packages/api"
    source = api / "bonds/payments/capture/src/provider.ts"
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript payment capture provider are required")
    origin = "https://app.example.test"
    monkeypatch.setenv("APP_ORIGIN", origin)
    start = datetime(2026, 1, 31, tzinfo=UTC).timestamp()
    now = start
    secret = token_urlsafe(32)
    script = """
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      const redirects = process.argv[2];
      registerHooks({resolve(name, context, next) {
        if (name === '@molecule/api-payments') return {url: redirects, shortCircuit: true};
        if (name.startsWith('./') && name.endsWith('.js')) return next(name.slice(0, -3) + '.ts', context);
        return next(name, context);
      }});
      const {createPaymentsCaptureProvider} = await import(process.argv[1]);
      const {secret, start} = JSON.parse(readFileSync(0, 'utf8'));
      let now = start;
      const c = createPaymentsCaptureProvider({now: () => now, webhookSecret: secret,
        strictCatalog: true, autoCompleteCheckout: false,
        catalog: {monthly: {productId: 'product', unitAmount: 1700, currency: 'eur', interval: 'month'}}});
      const checkout = result => new URL(result.checkoutUrl).searchParams.get('sessionId');
      const unexpected = await c.updateSubscription({userId: 'owner', newProductId: 'missing'});
      const order = {userId: 'owner', newProductId: 'monthly', quantity: 2};
      const first = await c.updateSubscription(order);
      const repeat = await c.updateSubscription(order);
      c.completeCheckout(checkout(first), {outcome: 'declined'});
      const declined = await c.verifySubscription(checkout(first));
      const next = await c.updateSubscription(order);
      const settled = c.completeCheckout(checkout(next));
      const verified = await c.verifySubscription(settled.id);
      const portal = await c.createPortalSession({userId: 'owner', returnUrl: ''});
      now = Date.parse(verified.expiresAt);
      const expired = await c.verifySubscription(settled.id);
      const upgrade = await c.updateSubscription({...order, quantity: 4});
      c.renewSubscription(settled.subscriptionId);
      const event = c.buildWebhookRequest({type: 'customer.subscription.updated', subscriptionId: settled.subscriptionId});
      const delivery = await c.handleWebhookEvent(event);
      const refund = c.refund({subscriptionId: settled.subscriptionId, reason: 'fixture'});
      const states = c.getCaptured().operations.map(({method, outcome}) => [method, outcome]);
      process.stdout.write(JSON.stringify({unexpected, first, repeat, declined, next, verified,
        portal, expired, upgrade, rawBody: event.rawBody, signature: event.headers['stripe-signature'],
        delivery, refund, states}));
    """
    reference = subprocess.run(
        [node, "--input-type=module", "-e", script, source.as_uri(),
         (api / "core/payments/src/redirect.ts").as_uri()],
        input=json.dumps({"secret": secret, "start": int(start * 1000)}),
        env={"APP_ORIGIN": origin},
        capture_output=True,
        check=False,
        text=True,
        timeout=16,
    )
    assert reference.returncode == 0
    expected = json.loads(reference.stdout)
    capture = PaymentsCapture(
        clock=lambda: now, webhook_secret=secret, strict_catalog=True,
        auto_complete_checkout=False,
        catalog={"monthly": CapturePrice("product", 1700, "eur", "month")},
    )
    unexpected = await capture.update_subscription("owner", "missing")
    first = await capture.update_subscription("owner", "monthly", quantity=2)
    repeat = await capture.update_subscription("owner", "monthly", quantity=2)
    capture.complete_checkout(checkout_id(first), outcome="declined")
    declined = await capture.verify_subscription(checkout_id(first))
    next_order = await capture.update_subscription("owner", "monthly", quantity=2)
    settled = capture.complete_checkout(checkout_id(next_order))
    verified = await capture.verify_subscription(settled.id)
    assert verified is not None and settled.subscription_id is not None
    assert verified["data"].pop("userId") == "owner"
    portal = await capture.create_portal_session("owner", "")
    now = datetime.fromisoformat(verified["expiresAt"]).timestamp()
    expired = await capture.verify_subscription(settled.id)
    upgrade = await capture.update_subscription("owner", "monthly", quantity=4)
    capture.renew_subscription(settled.subscription_id)
    event = capture.build_webhook_request(
        "customer.subscription.updated", subscription_id=settled.subscription_id
    )
    delivery = await capture.handle_webhook_event(event)
    assert delivery is not None
    assert delivery["subscription"].pop("transactionId") == settled.subscription_id
    refund = capture.refund(settled.subscription_id, reason="fixture")
    assert bool(event.headers[SIGNATURE_HEADER] == expected.pop("signature"))
    assert {
        "unexpected": unexpected, "first": first, "repeat": repeat, "declined": declined,
        "next": next_order, "verified": verified, "portal": portal, "expired": expired,
        "upgrade": upgrade, "rawBody": event.raw_body.decode(), "delivery": delivery,
        "refund": refund,
        "states": [[op["method"], op["outcome"]] for op in capture.get_captured().operations],
    } == expected


async def test_capture_shared_ledger_reset_and_live_secret_configuration(monkeypatch):
    monkeypatch.delenv("PAYMENTS_CAPTURE_WEBHOOK_SECRET", raising=False)
    monkeypatch.setenv("NODE_ENV", "production")
    ledger = PaymentsCaptureLedger()
    first = PaymentsCapture(ledger=ledger)
    second = PaymentsCapture(ledger=ledger)
    old = first.build_webhook_request("fixture", data_object={})
    with pytest.raises(RuntimeError, match="PAYMENTS_CAPTURE_WEBHOOK_SECRET"):
        await first.handle_webhook_event(old)
    monkeypatch.setenv("PAYMENTS_CAPTURE_WEBHOOK_SECRET", token_urlsafe(32))
    latest = first.build_webhook_request("fixture", data_object={})
    assert await second.handle_webhook_event(old) is None
    assert await second.handle_webhook_event(latest) == {"type": "fixture"}
    snapshot = ledger.snapshot()
    reference = ledger.records
    first.clear()
    assert ledger.records is reference and not reference.webhook_events
    assert len(snapshot.webhook_events) == 2
    next_event = second.build_webhook_request("fixture", data_object={})
    assert next_event.event["id"] == old.event["id"]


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
