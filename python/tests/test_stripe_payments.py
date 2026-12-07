"""Verify Stripe's form API and webhook contract against a local receiver."""

import asyncio
import json
import logging
from dataclasses import dataclass, field
from secrets import token_urlsafe
from urllib.parse import parse_qs
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, Request

from molecule_api.bonds.stripe_payments import StripePayments
from molecule_api.bonds.stripe_webhooks import SIGNATURE_HEADER, sign_webhook
from molecule_api.http import ApiError
from molecule_api.project import from_environment
from molecule_api.server import PAYMENT

NOW = 1_800_000_000


@dataclass
class StripeReceiver:
    api_key: str = field(repr=False)
    setup_secret: str = field(repr=False)
    origin: str = ""
    calls: list = field(default_factory=list, repr=False)
    price: str = "price_monthly"
    owner: str = ""
    subscription_status: str = "active"
    item_period: bool = True
    cancel_at_period_end: bool = False
    quantity: int = 1

    def subscription(self):
        price = {"product": "prod_service", "id": self.price}
        item = {"id": "si_stub", "price": price, "quantity": self.quantity}
        body = {
            "id": "sub_stub",
            "customer": "cus_stub",
            "status": self.subscription_status,
            "cancel_at_period_end": self.cancel_at_period_end,
            "metadata": {"userId": self.owner},
            "items": {"data": [item]},
        }
        (item if self.item_period else body)["current_period_end"] = NOW + 3600
        return body

    def respond(self, method, path, fields):
        if path == "/v1/checkout/sessions" and method == "POST":
            self.owner = fields["client_reference_id"][0]
            self.price = fields["line_items[0][price]"][0]
            self.quantity = int(fields["line_items[0][quantity]"][0])
            return 200, {"id": "cs_stub", "url": "https://stripe.example.test/checkout"}
        if path == "/v1/checkout/sessions/cs_stub" and method == "GET":
            return 200, {
                "mode": "subscription",
                "status": "complete",
                "subscription": "sub_stub",
                "client_reference_id": self.owner,
            }
        if path == "/v1/subscriptions/sub_stub":
            if method == "POST":
                if "items[0][price]" in fields:
                    self.price = fields["items[0][price]"][0]
                    self.quantity = int(fields["items[0][quantity]"][0])
                if fields.get("cancel_at_period_end") == ["true"]:
                    self.cancel_at_period_end = True
            return 200, self.subscription()
        if path == "/v1/billing_portal/sessions" and method == "POST":
            return 200, {"id": "bps_stub", "url": "https://stripe.example.test/portal"}
        if path == "/v1/customers" and method == "POST":
            return 200, {"id": "cus_stub"}
        if path == "/v1/setup_intents" and method == "POST":
            return 200, {"id": "seti_stub", "client_secret": self.setup_secret}
        if path == "/v1/payment_methods/pm_stub" and method == "GET":
            return 200, {
                "id": "pm_stub",
                "card": {
                    "brand": "visa",
                    "last4": "4242",
                    "exp_month": 8,
                    "exp_year": 2030,
                },
            }
        if path == "/v1/payment_methods/pm_stub/detach" and method == "POST":
            return 200, {"id": "pm_stub", "customer": None}
        return 404, {"error": {"message": self.api_key}}


@pytest.fixture
async def stripe_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    stub = StripeReceiver(token_urlsafe(32), token_urlsafe(32))

    async def accept(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = dict(line.split(": ", 1) for line in lines[1:] if line)
            length = int(headers.get("Content-Length", 0))
            body = await reader.readexactly(length) if length else b""
            if headers.get("Authorization") != f"Bearer {stub.api_key}":
                status, result = 401, {}
            elif (
                method == "POST"
                and headers.get("Content-Type") != "application/x-www-form-urlencoded"
            ):
                status, result = 400, {}
            else:
                fields = parse_qs(body.decode())
                stub.calls.append(
                    (method, path, fields, headers.get("Idempotency-Key"))
                )
                status, result = stub.respond(method, path, fields)
            payload = json.dumps(result).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(payload)}\r\nX-Private-Diagnostic: {stub.api_key}\r\nConnection: close\r\n\r\n".encode()
                + payload,
            )
            await writer.drain()
        except asyncio.IncompleteReadError:
            return
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    async with server:
        stub.origin = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1"
        yield stub


async def test_hosted_payment_operations_use_stored_customer_and_subscription(
    resource_database, stripe_stub, caplog
):
    caplog.set_level(logging.DEBUG)
    stripe = StripePayments(
        secret_key=stripe_stub.api_key, endpoint=stripe_stub.origin, clock=lambda: NOW
    )
    user_id = str(uuid4())
    app = from_environment(
        resource_database, [PAYMENT], named_providers={"payments": {"stripe": stripe}}
    )
    async with app.router.lifespan_context(app):
        checkout = await stripe.update_subscription(
            user_id, "price_monthly", quantity=3
        )
        assert checkout == {
            "updated": False,
            "checkoutUrl": "https://stripe.example.test/checkout",
        }
        _, _, form, key = stripe_stub.calls[-1]
        assert form["line_items[0][quantity]"] == ["3"]
        assert (
            form["metadata[userId]"]
            == form["subscription_data[metadata][userId]"]
            == [user_id]
        )
        assert form["success_url"] == [
            "https://app.example.test/plan-updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}"
        ]
        await stripe.update_subscription(user_id, "price_monthly", quantity=3)
        assert key == stripe_stub.calls[-1][3]
        await stripe.update_subscription(user_id, "price_monthly", quantity=4)
        assert key != stripe_stub.calls[-1][3]
        expected = await stripe.verify_subscription("cs_stub")
        assert (
            expected
            and expected["priceId"] == "price_monthly"
            and expected["productId"] == "prod_service"
        )
        assert expected["data"] == {
            "customerId": "cus_stub",
            "subscriptionId": "sub_stub",
            "viaCheckoutSession": True,
            "userId": user_id,
        }
        stripe_stub.item_period = False
        assert (await stripe.verify_subscription("sub_stub"))["expiresAt"] == expected[
            "expiresAt"
        ]
        stripe_stub.item_period = True
        records = app.state.bonds.get("paymentRecords")
        await records.store(
            {
                "userId": user_id,
                "platformKey": "stripe",
                "transactionId": "sub_stub",
                "productId": "prod_service",
                "data": expected["data"],
            }
        )
        stripe_stub.subscription_status = "past_due"
        assert await stripe.verify_subscription("sub_stub") is None
        assert await stripe.update_subscription(user_id, "price_team") == {
            "updated": False
        }
        stripe_stub.subscription_status = "active"
        assert (await stripe.update_subscription(user_id, "price_team", quantity=9))[
            "updated"
        ]
        _, _, form, _ = stripe_stub.calls[-1]
        assert form == {
            "proration_behavior": ["always_invoice"],
            "payment_behavior": ["error_if_incomplete"],
            "items[0][id]": ["si_stub"],
            "items[0][price]": ["price_team"],
            "items[0][quantity]": ["9"],
        }
        assert await stripe.cancel_subscription(user_id)
        assert (await stripe.verify_subscription("sub_stub"))["autoRenews"] is False
        assert (await stripe.create_portal_session(user_id))[
            "url"
        ] == "https://stripe.example.test/portal"
        assert stripe_stub.calls[-1][2] == {
            "customer": ["cus_stub"],
            "return_url": ["https://app.example.test"],
        }
        stripe_stub.subscription_status = "canceled"
        assert (await stripe.update_subscription(user_id, "price_team"))["checkoutUrl"]
        assert stripe_stub.calls[-1][2]["customer"] == ["cus_stub"]
        assert await stripe.verify_subscription("sub_wrong") is None
    assert bool(stripe_stub.api_key not in caplog.text)


async def test_saved_card_setup_and_detach(stripe_stub):
    stripe = StripePayments(secret_key=stripe_stub.api_key, endpoint=stripe_stub.origin)
    try:
        intent = await stripe.create_setup_intent(
            {"metadata": {"userId": "account"}, "idempotencyKey": "stable"}
        )
        assert intent["customerId"] == "cus_stub"
        assert bool(intent["clientSecret"] == stripe_stub.setup_secret)
        assert stripe_stub.calls[0][3] == "stable:customer"
        assert stripe_stub.calls[1][3] == "stable"
        assert stripe_stub.calls[1][2]["usage"] == ["off_session"]
        card = await stripe.get_payment_method("pm_stub")
        assert card == {
            "id": "pm_stub",
            "brand": "visa",
            "last4": "4242",
            "expMonth": 8,
            "expYear": 2030,
        }
        assert await stripe.detach_payment_method("pm_stub")
    finally:
        await stripe.close()


async def test_signed_stripe_webhook_and_configuration_failure(monkeypatch):
    monkeypatch.delenv("STRIPE_SECRET_KEY", raising=False)
    signing_key = token_urlsafe(32)
    stripe = StripePayments(webhook_secret=signing_key, clock=lambda: NOW)
    with pytest.raises(ApiError) as problem:
        await stripe.verify_subscription("sub_missing")
    assert problem.value.status == 503
    assert problem.value.key == "config.notConfigured"
    app = FastAPI()

    @app.post("/webhook")
    async def deliver(request: Request):
        return await stripe.handle_webhook_event(request)

    body = json.dumps(
        {
            "type": "customer.subscription.deleted",
            "data": {
                "object": {
                    "id": "sub_stub",
                    "customer": "cus_stub",
                    "status": "canceled",
                }
            },
        }
    ).encode()
    signature = sign_webhook(body, signing_key, NOW)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        verified = (
            await client.post(
                "/webhook", content=body, headers={SIGNATURE_HEADER: signature}
            )
        ).json()
        assert verified["type"] == "canceled"
        assert verified["subscription"]["transactionId"] == "sub_stub"
        assert verified["subscription"]["isActive"] is False
        invalid = await client.post(
            "/webhook", content=body + b" ", headers={SIGNATURE_HEADER: signature}
        )
        assert invalid.json() is None
    await stripe.close()
