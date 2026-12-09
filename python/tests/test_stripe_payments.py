"""Verify Stripe's form API and webhook contract against a local receiver."""

import asyncio
import json
import logging
import os
from dataclasses import dataclass, field
from secrets import token_urlsafe
from time import time
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, Request
from molecule_api.bonds.stripe_payments import StripePayments, normalize_subscription
from molecule_api.bonds.stripe_webhooks import (
    SIGNATURE_HEADER,
    normalize_subscription_status,
    sign_webhook,
)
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
    wire_headers: list = field(default_factory=list, repr=False)
    private_diagnostic: bool = True
    card_mode: str = "default"
    charge_mode: str = "succeeded"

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
        (item if self.item_period else body).update(
            {
                "current_period_start": NOW - 3600,
                "current_period_end": NOW + 3600,
            }
        )
        return body

    def respond(self, method, path, fields):
        if path == "/v1/checkout/sessions" and method == "POST":
            self.owner = fields["client_reference_id"][0]
            self.price = fields["line_items[0][price]"][0]
            self.quantity = int(fields["line_items[0][quantity]"][0])
            return 200, {"id": "cs_stub", "url": "https://stripe.example.test/checkout"}
        if path == "/v1/checkout/sessions/cs_stub" and method == "GET":
            return 200, {
                "id": "cs_stub",
                "url": None,
                "mode": "subscription",
                "status": "complete",
                "subscription": "sub_stub",
                "client_reference_id": self.owner,
            }
        if path == "/v1/subscriptions/sub_stub":
            if method == "DELETE":
                self.subscription_status = "canceled"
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
        if path == "/v1/customers/cus_stub" and method == "GET":
            if self.card_mode == "lookup-error":
                return 404, {
                    "error": {
                        "type": "invalid_request_error",
                        "message": "Missing customer",
                    }
                }
            default = {"id": "pm_default"} if self.card_mode == "default" else None
            return 200, {
                "id": "cus_stub",
                "invoice_settings": {"default_payment_method": default},
            }
        if path == "/v1/payment_methods":
            return 200, {
                "data": [] if self.card_mode == "missing" else [{"id": "pm_fallback"}]
            }
        if path == "/v1/payment_intents":
            if self.charge_mode == "declined":
                return 402, {
                    "error": {
                        "type": "card_error",
                        "code": "card_declined",
                        "decline_code": "insufficient_funds",
                        "message": "Fixture declined the card.",
                        "payment_intent": {
                            "id": "pi_stub",
                            "status": "requires_payment_method",
                        },
                    }
                }
            return 200, {
                "id": "pi_stub",
                "status": self.charge_mode,
                "amount_received": int(fields["amount"][0]),
                "last_payment_error": {"message": "Fixture requires authentication."},
            }
        if path == "/v1/invoiceitems":
            return 200, {"id": "ii_stub", "amount": int(fields["amount"][0])}
        if path == "/v1/accounts" and method == "POST":
            return 200, {"id": "acct_stub"}
        if path == "/v1/account_links":
            return 200, {
                "url": "https://stripe.example.test/onboarding",
                "expires_at": NOW,
            }
        if path == "/v1/transfers":
            return 200, {
                "id": "tr_stub",
                "amount": int(fields["amount"][0]),
                "currency": fields["currency"][0],
                "destination": {"id": fields["destination"][0]},
                "transfer_group": fields["transfer_group"][0],
            }
        if path == "/v1/payouts":
            return 200, {
                "id": "po_stub",
                "amount": int(fields["amount"][0]),
                "currency": fields["currency"][0],
                "status": "pending",
                "arrival_date": NOW + 86400,
            }
        if path == "/v1/accounts/acct_stub":
            return 200, {
                "id": "acct_stub",
                "type": "express",
                "charges_enabled": True,
                "payouts_enabled": False,
                "requirements": {"currently_due": ["business_profile.url"]},
            }
        return 404, {"error": {"message": self.api_key}}


@pytest.fixture
async def stripe_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    stub = StripeReceiver(token_urlsafe(32), token_urlsafe(32))

    async def accept(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, target, _ = lines[0].split(" ", 2)
            path = urlsplit(target).path
            headers = {
                name.lower(): value
                for name, value in (line.split(": ", 1) for line in lines[1:] if line)
            }
            length = int(headers.get("content-length", 0))
            body = await reader.readexactly(length) if length else b""
            if headers.get("authorization") != f"Bearer {stub.api_key}":
                status, result = 401, {}
            elif (
                method == "POST"
                and headers.get("content-type") != "application/x-www-form-urlencoded"
            ):
                status, result = 400, {}
            else:
                fields = {**parse_qs(urlsplit(target).query), **parse_qs(body.decode())}
                stub.calls.append(
                    (method, path, fields, headers.get("idempotency-key"))
                )
                stub.wire_headers.append(
                    (headers.get("stripe-account"), headers.get("stripe-version"))
                )
                status, result = stub.respond(method, path, fields)
            payload = json.dumps(result).encode()
            diagnostic = (
                f"X-Private-Diagnostic: {stub.api_key}\r\n"
                if stub.private_diagnostic
                else ""
            )
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(payload)}\r\n{diagnostic}Connection: close\r\n\r\n".encode()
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


async def test_stripe_sdk_and_python_match_managed_payments_and_connect(
    stripe_stub,
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original Stripe dependencies are unavailable")
    stub = stripe_stub
    stub.private_diagnostic = False
    webhook_secret = token_urlsafe(32)
    clock = time()
    api = StripePayments(
        secret_key=stub.api_key,
        webhook_secret=webhook_secret,
        endpoint=stub.origin,
        clock=lambda: clock,
    )
    now = int(clock)
    signed_events = []
    for event_type in (
        "account.updated",
        "payout.created",
        "transfer.created",
        "application_fee.refunded",
        "billing.unknown",
    ):
        raw_body = json.dumps(
            {
                "type": event_type,
                "data": {
                    "object": {"id": "stripe_fixture_resource", "account": "acct_stub"}
                },
            }
        )
        signed_events.append(
            (
                raw_body,
                {
                    "stripe-signature": [
                        sign_webhook(raw_body.encode(), webhook_secret, now)
                    ],
                    "stripe-account": ["acct_header"],
                },
            )
        )

    async def original(program, **options):
        return await run_original_provider(
            "bonds/payments/stripe",
            """
            process.env.STRIPE_SECRET_KEY = data.key;
            process.env.STRIPE_WEBHOOK_SECRET = data.signing;
            const client = provider.getClient();
            client._setApiField('host', '127.0.0.1');
            client._setApiField('protocol', 'http');
            client._setApiField('port', data.port);
            client._setApiField('maxNetworkRetries', 0);
            """
            + program,
            {
                "key": stub.api_key,
                "port": urlsplit(stub.origin).port,
                "signing": webhook_secret,
                **options,
            },
            fixtures=[fixture],
        )

    try:
        account_operations = await original(
            """
            const output = [];
            output.push(await provider.createConnectedAccount({type: 'express', country: 'US',
              email: 'fixture@example.test', businessProfile: {name: 'Example company',
              supportEmail: 'support@example.test'}, metadata: {reference: 'fixture'}, idempotencyKey: 'account-1'}));
            output.push(await provider.createAccountLink({accountId: 'acct_stub', type: 'account_onboarding',
              returnUrl: 'https://app.example.test/return', refreshUrl: 'https://app.example.test/refresh',
              idempotencyKey: 'link-1'}));
            output.push(await provider.createTransfer({amount: 125, currency: 'usd', destination: 'acct_stub',
              sourceTransaction: 'ch_stub', transferGroup: 'group-1', idempotencyKey: 'transfer-1'}));
            output.push(await provider.createPayout({accountId: 'acct_stub', amount: 45, currency: 'usd',
              method: 'standard', metadata: {source: 'fixture'}, idempotencyKey: 'payout-1'}));
            output.push(await provider.getAccountStatus('acct_stub'));
            output.push(await provider.reportUsageOverage({customerId: 'cus_stub', amountCents: 25.5,
              priceId: 'price_usage', subscriptionId: 'sub_stub', description: 'Fixture metering',
              metadata: {reference: 'usage-1'}, idempotencyKey: 'overage-1'}));
            output.push(data.events.map(([body, headers]) => provider.processConnectWebhook(headers, body)));
            console.log(JSON.stringify(output));
            """,
            events=signed_events,
        )
        native_wire, native_headers = stub.calls.copy(), stub.wire_headers.copy()
        stub.calls.clear()
        stub.wire_headers.clear()
        assert [
            await api.create_connected_account(
                "express",
                "US",
                "fixture@example.test",
                business_profile={
                    "name": "Example company",
                    "supportEmail": "support@example.test",
                },
                metadata={"reference": "fixture"},
                idempotency_key="account-1",
            ),
            await api.create_account_link(
                "acct_stub",
                "https://app.example.test/return",
                "https://app.example.test/refresh",
                "account_onboarding",
                idempotency_key="link-1",
            ),
            await api.create_transfer(
                125,
                "usd",
                "acct_stub",
                source_transaction="ch_stub",
                transfer_group="group-1",
                idempotency_key="transfer-1",
            ),
            await api.create_payout(
                "acct_stub",
                45,
                "usd",
                method="standard",
                metadata={"source": "fixture"},
                idempotency_key="payout-1",
            ),
            await api.get_account_status("acct_stub"),
            await api.report_usage_overage(
                "cus_stub",
                25.5,
                "price_usage",
                subscription_id="sub_stub",
                description="Fixture metering",
                metadata={"reference": "usage-1"},
                idempotency_key="overage-1",
            ),
            [
                await api.process_connect_webhook(headers, body)
                for body, headers in signed_events
            ],
        ] == account_operations
        assert stub.calls == native_wire
        assert stub.wire_headers == native_headers
        assert ("acct_stub", "2026-07-29.dahlia") in native_headers
        stub.calls.clear()
        stub.wire_headers.clear()
        direct = await original(
            """
            const calls = [];
            calls.push(await provider.createCheckoutSession({
              priceId: 'price_monthly', quantity: 2.8, customerId: 'cus_stub',
              successUrl: 'https://app.example.test/success', cancelUrl: 'https://app.example.test/cancel',
              clientReferenceId: 'fixture-user', metadata: {userId: 'fixture-user'}, idempotencyKey: 'checkout-1',
            }));
            calls.push(await provider.getCheckoutSession('cs_stub'));
            const subscription = await provider.getSubscription('sub_stub');
            calls.push(subscription, provider.normalizeSubscription(subscription));
            calls.push(['active','trialing','unpaid','unknown'].map(provider.normalizeSubscriptionStatus));
            calls.push(await provider.updateSubscription('sub_stub', {
              cancel_at_period_end: true, items: [{id:'si_stub', price:'price_team', quantity: 6}],
            }));
            calls.push(await provider.createPortalSession({
              customerId:'cus_stub', returnUrl:'https://app.example.test/billing',
            }));
            calls.push(await provider.cancelSubscription('sub_stub'));
            console.log(JSON.stringify(calls));
            """,
        )
        native_wire = stub.calls.copy()
        stub.calls.clear()
        stub.wire_headers.clear()
        stub.subscription_status = "active"
        stub.cancel_at_period_end = False
        results = [
            await api.create_checkout_session(
                "price_monthly",
                "https://app.example.test/success",
                "https://app.example.test/cancel",
                quantity=2.8,
                customer_id="cus_stub",
                client_reference_id="fixture-user",
                metadata={"userId": "fixture-user"},
                idempotency_key="checkout-1",
            ),
            await api.get_checkout_session("cs_stub"),
        ]
        subscription = await api.get_subscription("sub_stub")
        results.extend(
            [
                subscription,
                normalize_subscription(subscription),
                [
                    normalize_subscription_status(name)
                    for name in ("active", "trialing", "unpaid", "unknown")
                ],
                await api.update_stripe_subscription(
                    "sub_stub",
                    {
                        "cancel_at_period_end": True,
                        "items": [
                            {"id": "si_stub", "price": "price_team", "quantity": 6}
                        ],
                    },
                ),
                await api.create_customer_portal_session(
                    "cus_stub", "https://app.example.test/billing"
                ),
                await api.cancel_stripe_subscription("sub_stub"),
            ]
        )
        assert results == direct
        assert stub.calls == native_wire

        for card, outcome in (
            ("default", "succeeded"),
            ("fallback", "requires_action"),
            ("lookup-error", "declined"),
            ("missing", "failed"),
        ):
            stub.card_mode, stub.charge_mode = card, outcome
            stub.calls.clear()
            stub.wire_headers.clear()
            expected = await original(
                """
                const result = await provider.chargeOffSession({
                  customerId: 'cus_stub', amountCents: 25.5,
                  description: 'Fixture top-up', metadata: {reference: 'topup'},
                  idempotencyKey: 'reusable-charge-fixture',
                });
                console.log(JSON.stringify(result));
                """
            )
            expected_wire = stub.calls.copy()
            stub.calls.clear()
            actual = await api.charge_off_session(
                "cus_stub",
                25.5,
                description="Fixture top-up",
                metadata={"reference": "topup"},
                idempotency_key="reusable-charge-fixture",
            )
            assert actual == expected, (card, outcome)
            assert stub.calls == expected_wire
            assert actual["amountCents"] == (26 if outcome == "succeeded" else 0)
        body, _ = signed_events[0]
        with pytest.raises(RuntimeError, match="authentication failed"):
            await api.process_connect_webhook(
                {SIGNATURE_HEADER: "invalid-header"}, body
            )
    finally:
        await api.close()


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
