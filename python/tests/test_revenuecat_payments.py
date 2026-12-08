"""Verify RevenueCat through local customer-info and signed notification requests."""

import asyncio
import json
import logging
import os
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from time import time
from urllib.parse import unquote

import httpx
import pytest
from fastapi import FastAPI, Request
from molecule_api.bonds.revenuecat_payments import (
    SIGNATURE_HEADER,
    RevenueCatPayments,
    normalize_subscription,
    parse_webhook_event,
)
from molecule_api.bonds.stripe_webhooks import sign_webhook
from molecule_api.http import ApiError
from molecule_api.project import from_environment
from molecule_api.server import PAYMENT, USER


@dataclass
class RevenueCatStub:
    secret: str = field(repr=False)
    origin: str = ""
    app_user_ids: list = field(default_factory=list)
    subscription: dict = field(default_factory=dict)


@pytest.fixture
async def revenuecat_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.delenv("REVENUECAT_ALLOW_SANDBOX", raising=False)
    stub = RevenueCatStub(token_urlsafe(32))
    now = datetime.now(UTC)
    stub.subscription.update(
        expires_date=(now - timedelta(minutes=10)).isoformat(),
        grace_period_expires_date=(now + timedelta(days=1)).isoformat(),
        purchase_date=(now - timedelta(days=1)).isoformat(),
        store_transaction_id=11223344,
        period_type="trial",
    )

    async def accept(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = {
                name.lower(): value
                for name, value in (line.split(": ", 1) for line in lines[1:] if line)
            }
            if (
                method != "GET"
                or headers.get("authorization") != f"Bearer {stub.secret}"
            ):
                status, result = 401, {}
            elif path.startswith("/v1/subscribers/"):
                app_id = unquote(path.removeprefix("/v1/subscribers/"))
                stub.app_user_ids.append(app_id)
                status, result = (
                    200,
                    {
                        "subscriber": {
                            "original_app_user_id": "original-store-account",
                            "entitlements": {
                                "premium": {"product_identifier": "com.example.paid"}
                            },
                            "subscriptions": {"com.example.paid": stub.subscription},
                        }
                    },
                )
            else:
                status, result = 404, {}
            payload = json.dumps(result).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(payload)}\r\nX-Private-Diagnostic: {stub.secret}\r\nConnection: close\r\n\r\n".encode()
                + payload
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


async def test_revenuecat_verification_matches_original_on_same_receiver(
    revenuecat_stub, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    if not fixture:
        pytest.skip("Pinned Molecule payment and configuration packages are required")
    stub = revenuecat_stub
    key = token_urlsafe(32)
    authorization = token_urlsafe(24)
    now = int(time())
    event = {
        "type": "CANCELLATION",
        "cancel_reason": "UNSUBSCRIBE",
        "original_app_user_id": "original",
        "app_user_id": "alias",
        "product_id": "com.example.paid",
        "entitlement_ids": ["premium"],
        "expiration_at_ms": (now + 3600) * 1000,
    }
    raw = json.dumps({"event": event})
    signature = sign_webhook(raw.encode(), key, now)
    headers = {"Authorization": authorization, SIGNATURE_HEADER: signature}
    reference = await run_original_provider(
        "bonds/payments/revenuecat",
        """
        const {setProvider} = await import('@molecule/api-config');
        const {createProvider} = await import('@molecule/api-config-env');
        setProvider(createProvider({REVENUECAT_BASE_URL:data.endpoint}));
        if (provider.getBaseUrl() !== data.endpoint) throw new Error('Missing fixture endpoint');
        process.env.REVENUECAT_SECRET_API_KEY = data.apiKey;
        process.env.REVENUECAT_WEBHOOK_SIGNING_SECRET = data.webhookKey;
        process.env.REVENUECAT_WEBHOOK_AUTHORIZATION = data.headers.Authorization;
        const payments = provider.paymentProvider;
        const verified = await payments.verifyReceipt('subscriber/alias','premium');
        const missing = await payments.verifyReceipt('subscriber/alias','missing');
        const accepted = await payments.handleWebhookEvent({headers:data.headers,rawBody:Buffer.from(data.raw)});
        const tampered = await payments.handleWebhookEvent({headers:data.headers,rawBody:Buffer.from(data.raw+' ')});
        process.stdout.write(JSON.stringify({verified,missing,accepted,tampered}));
        """,
        {
            "endpoint": stub.origin,
            "apiKey": stub.secret,
            "webhookKey": key,
            "headers": headers,
            "raw": raw,
        },
        fixtures=(fixture,),
    )
    payments = RevenueCatPayments(
        api_key=stub.secret,
        endpoint=stub.origin,
        webhook_signing_secret=key,
        webhook_authorization=authorization,
        clock=lambda: now,
    )
    app = FastAPI()

    @app.post("/webhook")
    async def receive_webhook(request: Request):
        return await payments.handle_webhook_event(request)

    try:
        verified = await payments.verify_receipt("subscriber/alias", "premium")
        missing = await payments.verify_receipt("subscriber/alias", "missing")
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            accepted = (
                await client.post("/webhook", content=raw, headers=headers)
            ).json()
            tampered = (
                await client.post("/webhook", content=raw + " ", headers=headers)
            ).json()
    finally:
        await payments.close()
    assert reference == {
        "verified": verified,
        "missing": missing,
        "accepted": accepted,
        "tampered": tampered,
    }
    assert stub.app_user_ids == ["subscriber/alias"] * 4


async def test_grace_period_sandbox_refund_and_missing_configuration(
    revenuecat_stub, caplog, monkeypatch
):
    caplog.set_level(logging.DEBUG)
    stub = revenuecat_stub
    provider = RevenueCatPayments(api_key=stub.secret, endpoint=stub.origin)
    simulator = RevenueCatPayments(
        api_key=stub.secret, endpoint=stub.origin, allow_sandbox=True
    )
    try:
        verified = await provider.verify_receipt("subscriber/alias", "premium")
        assert verified["productId"] == "com.example.paid"
        assert (
            verified["priceId"] == "premium" and verified["transactionId"] == "11223344"
        )
        assert stub.app_user_ids == ["subscriber/alias"]
        assert verified["data"]["customerId"] == "original-store-account"
        assert (
            normalize_subscription("com.example.paid", stub.subscription)["status"]
            == "trialing"
        )
        stub.subscription["billing_issues_detected_at"] = datetime.now(UTC).isoformat()
        assert (
            normalize_subscription("com.example.paid", stub.subscription)["status"]
            == "past_due"
        )
        stub.subscription["unsubscribe_detected_at"] = datetime.now(UTC).isoformat()
        assert (await provider.verify_receipt("subscriber/alias", "com.example.paid"))[
            "autoRenews"
        ] is False
        stub.subscription["is_sandbox"] = True
        assert await provider.verify_receipt("subscriber", "premium") is None
        assert await simulator.verify_receipt("subscriber", "premium") is not None
        stub.subscription["refunded_at"] = datetime.now(UTC).isoformat()
        assert await simulator.verify_receipt("subscriber", "premium") is None
    finally:
        await provider.close()
        await simulator.close()
    assert bool(stub.secret not in caplog.text)
    monkeypatch.delenv("REVENUECAT_SECRET_API_KEY", raising=False)
    with pytest.raises(ApiError) as error:
        await RevenueCatPayments().verify_receipt("subscriber", "premium")
    assert error.value.key == "config.notConfigured" and error.value.status == 503


async def test_webhook_requires_all_configured_credentials_and_raw_bytes():
    now = int(time())
    authorization, secret = token_urlsafe(20), token_urlsafe(32)
    provider = RevenueCatPayments(
        webhook_authorization=authorization,
        webhook_signing_secret=secret,
        clock=lambda: now,
    )
    event = {
        "type": "CANCELLATION",
        "cancel_reason": "UNSUBSCRIBE",
        "original_app_user_id": "original",
        "app_user_id": "alias",
        "product_id": "com.example.paid",
        "entitlement_ids": ["premium"],
        "expiration_at_ms": (now + 3600) * 1000,
    }
    body = json.dumps({"event": event}).encode()
    app = FastAPI()

    @app.post("/webhook")
    async def deliver(request: Request):
        return await provider.handle_webhook_event(request)

    headers = {
        "Authorization": authorization,
        SIGNATURE_HEADER: sign_webhook(body, secret, now),
    }
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        result = (await client.post("/webhook", content=body, headers=headers)).json()
        assert result["type"] == "unsubscribed"
        assert result["subscription"]["customerId"] == "original"
        assert (
            result["subscription"]["isActive"]
            and not result["subscription"]["autoRenews"]
        )
        assert (
            await client.post("/webhook", content=body + b" ", headers=headers)
        ).json() is None
        assert (
            await client.post(
                "/webhook", content=body, headers={"Authorization": authorization}
            )
        ).json() is None
        stale = {**headers, SIGNATURE_HEADER: sign_webhook(body, secret, now - 301)}
        assert (
            await client.post("/webhook", content=body, headers=stale)
        ).json() is None
        unauthorized = {SIGNATURE_HEADER: headers[SIGNATURE_HEADER]}
        assert (
            await client.post("/webhook", content=body, headers=unauthorized)
        ).json() is None
    refund = parse_webhook_event(
        {"event": {**event, "cancel_reason": "CUSTOMER_SUPPORT"}},
        now=now,
        allow_sandbox=False,
    )
    assert refund["type"] == "refund" and refund["subscription"]["isActive"] is False
    assert (
        parse_webhook_event(
            {"event": {**event, "environment": "SANDBOX"}}, now=now, allow_sandbox=False
        )
        is None
    )
    assert parse_webhook_event(
        {"event": {"type": "TRANSFER"}}, now=now, allow_sandbox=False
    ) == {"type": "transfer"}


async def test_user_cannot_verify_another_revenuecat_identifier(
    resource_database, revenuecat_stub, monkeypatch
):
    key = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", key)
    monkeypatch.setenv("JWT_PUBLIC_KEY", key)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    provider = RevenueCatPayments(
        api_key=revenuecat_stub.secret, endpoint=revenuecat_stub.origin
    )
    app = from_environment(
        resource_database,
        [USER, PAYMENT],
        named_providers={"payments": {"revenuecat": provider}},
    )
    plans = app.state.bonds.get("plans")
    plans.register_plans(
        {
            "premium": {
                **plans.find_plan("stripeMonthly"),
                "planKey": "premium",
                "platformKey": "revenuecat",
                "platformProductId": "premium",
            }
        }
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        user = await client.post(
            "/api/users",
            json={"email": "member@example.test", "password": "validpassword"},
        )
        assert user.status_code == 201
        body = user.json()
        auth = {"Authorization": f"Bearer {body['accessToken']}"}
        identifier = body["user"]["id"]
        target = f"/api/users/{identifier}/verify-payment/revenuecat"
        refused = await client.post(
            target, headers=auth, json={"receipt": "different-id", "planKey": "premium"}
        )
        assert refused.status_code == 400
        assert revenuecat_stub.app_user_ids == []
        valid = await client.post(
            target, headers=auth, json={"receipt": identifier, "planKey": "premium"}
        )
        assert valid.status_code == 200
        assert revenuecat_stub.app_user_ids == [identifier]
        assert valid.json()["props"]["planKey"] == "premium"
