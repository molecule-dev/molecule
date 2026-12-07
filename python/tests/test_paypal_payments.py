"""Check PayPal's token, billing, order, and webhook protocols locally."""

import asyncio
import json
import logging
from base64 import b64encode
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, Request

from molecule_api.bonds.paypal_payments import PayPalPayments
from molecule_api.http import ApiError
from molecule_api.project import from_environment
from molecule_api.server import PAYMENT


@dataclass
class PayPalReceiver:
    client_id: str = field(repr=False)
    client_secret: str = field(repr=False)
    token: str = field(repr=False)
    transmission_signature: str = field(repr=False)
    origin: str = ""
    token_hits: int = 0
    api_calls: list = field(default_factory=list, repr=False)
    owner: str = ""
    plan: str = "P-MONTHLY"
    subscription_status: str = "ACTIVE"
    order_status: str = "APPROVED"
    captures: int = 0
    require_approval: bool = True

    def subscription(self):
        return {
            "id": "I-READY",
            "plan_id": self.plan,
            "status": self.subscription_status,
            "custom_id": self.owner,
            "subscriber": {"payer_id": "payer-local"},
            "billing_info": {
                "next_billing_time": (datetime.now(UTC) + timedelta(days=1)).isoformat()
            },
        }

    def order(self):
        unit = {"reference_id": "PROD-ORDER", "custom_id": self.owner}
        if self.order_status == "COMPLETED":
            unit["payments"] = {
                "captures": [{"id": "CAPTURE-LOCAL", "status": "COMPLETED"}]
            }
        return {
            "id": "ORDER-LOCAL",
            "status": self.order_status,
            "purchase_units": [unit],
            "payer": {"payer_id": "payer-local"},
        }

    def respond(self, path, method, body):
        if path == "/v1/billing/subscriptions" and method == "POST":
            self.plan = body["plan_id"]
            self.owner = body["custom_id"]
            return 201, {
                "id": "I-READY",
                "links": [
                    {"rel": "approve", "href": "https://sandbox.paypal.com/approve"}
                ],
            }
        if path == "/v1/billing/subscriptions/I-READY" and method == "GET":
            return 200, self.subscription()
        if path == "/v1/billing/subscriptions/I-READY/revise" and method == "POST":
            if self.require_approval:
                return 200, {
                    "id": "I-READY",
                    "links": [
                        {
                            "rel": "payer-action",
                            "href": "https://sandbox.paypal.com/revise",
                        }
                    ],
                }
            self.plan = body["plan_id"]
            return 200, self.subscription()
        if path == "/v1/billing/subscriptions/I-READY/cancel" and method == "POST":
            self.subscription_status = "CANCELLED"
            return 204, {}
        if path.startswith("/v1/billing/plans/") and method == "GET":
            return 200, {"product_id": "PROD-SERVICE"}
        if path == "/v2/checkout/orders/ORDER-LOCAL" and method == "GET":
            return 200, self.order()
        if path == "/v2/checkout/orders/ORDER-LOCAL/capture" and method == "POST":
            self.order_status = "COMPLETED"
            self.captures += 1
            return 201, self.order()
        if path == "/v1/notifications/verify-webhook-signature" and method == "POST":
            accepted = (
                body.get("transmission_sig") == self.transmission_signature
                and body.get("webhook_id") == "local-webhook-id"
            )
            return 200, {"verification_status": "SUCCESS" if accepted else "FAILURE"}
        return 404, {"message": self.token}


@pytest.fixture
async def paypal_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    stub = PayPalReceiver(*(token_urlsafe(24) for _ in range(4)))
    basic = (
        "Basic " + b64encode(f"{stub.client_id}:{stub.client_secret}".encode()).decode()
    )

    async def receive(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = dict(line.split(": ", 1) for line in lines[1:] if line)
            length = int(headers.get("Content-Length", 0))
            content = await reader.readexactly(length) if length else b""
            if (
                path == "/v1/oauth2/token"
                and headers.get("Authorization") == basic
                and content == b"grant_type=client_credentials"
            ):
                stub.token_hits += 1
                status, result = 200, {"access_token": stub.token, "expires_in": 3600}
            elif headers.get("Authorization") == f"Bearer {stub.token}":
                parsed = json.loads(content) if content else {}
                if path != "/v1/notifications/verify-webhook-signature":
                    stub.api_calls.append(
                        (path, parsed, headers.get("PayPal-Request-Id"))
                    )
                status, result = stub.respond(path, method, parsed)
            else:
                status, result = 401, {}
            wire = b"" if status == 204 else json.dumps(result).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(wire)}\r\nX-Private-Diagnostic: {stub.token}\r\nConnection: close\r\n\r\n".encode()
                + wire
            )
            await writer.drain()
        except asyncio.IncompleteReadError:
            return
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    async with server:
        stub.origin = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        yield stub


def _provider(stub):
    return PayPalPayments(
        client_id=stub.client_id,
        client_secret=stub.client_secret,
        webhook_id="local-webhook-id",
        endpoint=stub.origin,
    )


async def test_paypal_subscription_and_sql_lifecycle(
    resource_database, paypal_stub, caplog
):
    caplog.set_level(logging.DEBUG)
    provider = _provider(paypal_stub)
    user_id = str(uuid4())
    app = from_environment(
        resource_database, [PAYMENT], named_providers={"payments": {"paypal": provider}}
    )
    async with app.router.lifespan_context(app):
        checkout = await provider.update_subscription(user_id, "P-MONTHLY")
        assert checkout["checkoutUrl"] == "https://sandbox.paypal.com/approve"
        _, body, key = paypal_stub.api_calls[-1]
        assert body["custom_id"] == user_id
        assert (
            body["application_context"]["return_url"]
            == "https://app.example.test/plan-updated?provider=paypal"
        )
        await provider.update_subscription(user_id, "P-MONTHLY")
        assert key == paypal_stub.api_calls[-1][2]
        paypal_stub.subscription_status = "APPROVED"
        assert await provider.verify_subscription("I-READY") is None
        paypal_stub.subscription_status = "ACTIVE"
        assert (
            await provider.verify_subscription_for_user("unrelated", "I-READY") is None
        )
        verified = await provider.verify_subscription_for_user(user_id, "I-READY")
        assert (
            verified["productId"] == "PROD-SERVICE"
            and verified["priceId"] == "P-MONTHLY"
        )
        assert verified["data"]["userId"] == user_id
        records = app.state.bonds.get("paymentRecords")
        await records.store(
            {
                "userId": user_id,
                "platformKey": "paypal",
                "transactionId": "I-READY",
                "productId": "PROD-SERVICE",
                "data": verified["data"],
            }
        )
        revised = await provider.update_subscription(user_id, "P-YEARLY")
        assert revised == {
            "updated": False,
            "checkoutUrl": "https://sandbox.paypal.com/revise",
        }
        paypal_stub.require_approval = False
        assert (await provider.update_subscription(user_id, "P-YEARLY"))["updated"]
        assert await provider.cancel_subscription(user_id)
        assert await provider.verify_subscription("I-READY") is None
    assert paypal_stub.token_hits == 1
    assert bool(
        paypal_stub.client_secret not in caplog.text
        and paypal_stub.token not in caplog.text
    )


async def test_only_the_bound_owner_can_capture_an_approved_order(paypal_stub):
    provider = _provider(paypal_stub)
    paypal_stub.owner = "account-owner"
    try:
        assert (
            await provider.verify_subscription_for_user(
                "different-account", "ORDER-LOCAL"
            )
            is None
        )
        assert paypal_stub.captures == 0
        verified = await provider.verify_subscription_for_user(
            "account-owner", "ORDER-LOCAL"
        )
        assert verified["transactionId"] == "CAPTURE-LOCAL"
        assert verified["productId"] == "PROD-ORDER" and verified["autoRenews"] is False
        repeated = await provider.verify_subscription_for_user(
            "account-owner", "ORDER-LOCAL"
        )
        assert repeated["transactionId"] == verified["transactionId"]
        assert paypal_stub.captures == 1
    finally:
        await provider.close()


async def test_webhook_reverification_and_missing_client_secret(
    paypal_stub, monkeypatch
):
    monkeypatch.delenv("PAYPAL_CLIENT_SECRET", raising=False)
    missing = PayPalPayments(client_id="local-client")
    with pytest.raises(ApiError) as error:
        await missing.verify_subscription("I-READY")
    assert error.value.key == "config.notConfigured" and error.value.status == 503
    provider = _provider(paypal_stub)
    app = FastAPI()

    @app.post("/webhook")
    async def webhook(request: Request):
        return await provider.handle_webhook_event(request)

    transmission = {
        "paypal-transmission-id": "local-delivery",
        "paypal-transmission-time": datetime.now(UTC).isoformat(),
        "paypal-transmission-sig": paypal_stub.transmission_signature,
        "paypal-auth-algo": "SHA256withRSA",
        "paypal-cert-url": "https://api.paypal.com/v1/notifications/certs/CERT-local",
    }
    event = {
        "event_type": "PAYMENT.SALE.COMPLETED",
        "resource": {"billing_agreement_id": "I-READY", "plan_id": "untrusted"},
    }
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            invalid = await client.post(
                "/webhook",
                headers={**transmission, "paypal-transmission-sig": "invalid"},
                json=event,
            )
            assert invalid.json() is None
            validated = await client.post("/webhook", headers=transmission, json=event)
            subscription = validated.json()["subscription"]
            assert validated.json()["type"] == "renewed"
            assert subscription["priceId"] == "P-MONTHLY" and subscription["isActive"]
            paypal_stub.subscription_status = "SUSPENDED"
            paused = await client.post("/webhook", headers=transmission, json=event)
            assert paused.json()["subscription"]["status"] == "past_due"
            assert paused.json()["subscription"]["isActive"] is False
    finally:
        await provider.close()
