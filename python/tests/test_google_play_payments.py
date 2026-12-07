"""Exercise Play Publisher verification and RTDN using a local service account receiver."""

import asyncio
import json
import logging
from base64 import b64encode
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from urllib.parse import parse_qs, unquote

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from molecule_api.bonds.google_play_payments import GooglePlayPayments
from molecule_api.http import ApiError
from molecule_api.project import from_environment
from molecule_api.server import PAYMENT, USER

PACKAGE = "test.molecule.billing"
PRODUCT = "pro_monthly"


@dataclass
class PlayReceiver:
    key: str = field(repr=False)
    receipt: str = field(repr=False)
    bearer: str = field(repr=False)
    origin: str = ""
    auth_count: int = 0
    acknowledgements: int = 0
    product_acknowledgements: int = 0
    fail_ack: bool = False
    order: str = "GPA.1000-2000-3000-40000"
    play_state: str = "SUBSCRIPTION_STATE_ACTIVE"
    purchase_state: int = 0
    expires: datetime = field(
        default_factory=lambda: datetime.now(UTC) + timedelta(days=1)
    )

    def subscription(self):
        return {
            "subscriptionState": self.play_state,
            "acknowledgementState": "ACKNOWLEDGEMENT_STATE_PENDING",
            "lineItems": [
                {"productId": "unrelated", "latestSuccessfulOrderId": "unknown"},
                {
                    "productId": PRODUCT,
                    "latestSuccessfulOrderId": self.order,
                    "expiryTime": self.expires.isoformat(),
                    "autoRenewingPlan": {
                        "autoRenewEnabled": self.play_state
                        == "SUBSCRIPTION_STATE_ACTIVE"
                    },
                },
            ],
        }


@pytest.fixture
async def play_receiver(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    credential = json.dumps({"client_email": "local@example.test", "private_key": pem})
    stub = PlayReceiver(credential, token_urlsafe(32), token_urlsafe(32))

    async def receive(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            path = unquote(path)
            headers = dict(line.split(": ", 1) for line in lines[1:] if line)
            length = int(headers.get("Content-Length", 0))
            body = await reader.readexactly(length) if length else b""
            status, result = 404, {"message": stub.bearer}
            if path == "/token" and method == "POST":
                fields = parse_qs(body.decode())
                try:
                    claims = jwt.decode(
                        fields["assertion"][0],
                        private.public_key(),
                        algorithms=["RS256"],
                        audience=f"{stub.origin}/token",
                    )
                except (KeyError, jwt.PyJWTError):
                    claims = {}
                if (
                    claims.get("iss") == "local@example.test"
                    and claims.get("scope")
                    == "https://www.googleapis.com/auth/androidpublisher"
                    and fields.get("grant_type")
                    == ["urn:ietf:params:oauth:grant-type:jwt-bearer"]
                ):
                    stub.auth_count += 1
                    status, result = (
                        200,
                        {"access_token": stub.bearer, "expires_in": 3600},
                    )
                else:
                    status, result = 401, {}
            elif headers.get("Authorization") == f"Bearer {stub.bearer}":
                prefix = f"/androidpublisher/v3/applications/{PACKAGE}/purchases"
                if (
                    method == "GET"
                    and path == f"{prefix}/subscriptionsv2/tokens/{stub.receipt}"
                ):
                    status, result = 200, stub.subscription()
                elif (
                    method == "POST"
                    and path
                    == f"{prefix}/subscriptions/{PRODUCT}/tokens/{stub.receipt}:acknowledge"
                ):
                    stub.acknowledgements += 1
                    status, result = (500 if stub.fail_ack else 204), {}
                elif (
                    method == "GET"
                    and path == f"{prefix}/products/coins/tokens/{stub.receipt}"
                ):
                    status, result = (
                        200,
                        {
                            "purchaseState": stub.purchase_state,
                            "acknowledgementState": 0,
                            "orderId": "one-time-order",
                        },
                    )
                elif (
                    method == "POST"
                    and path
                    == f"{prefix}/products/coins/tokens/{stub.receipt}:acknowledge"
                ):
                    stub.product_acknowledgements += 1
                    status, result = 204, {}
            payload = b"" if status == 204 else json.dumps(result).encode()
            writer.write(
                f"HTTP/1.1 {status} Stub\r\nContent-Type: application/json\r\nContent-Length: {len(payload)}\r\nX-Private-Diagnostic: {stub.bearer}\r\nConnection: close\r\n\r\n".encode()
                + payload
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


def provider_for(stub):
    return GooglePlayPayments(
        service_key=stub.key,
        package_name=PACKAGE,
        token_url=f"{stub.origin}/token",
        publisher_url=f"{stub.origin}/androidpublisher/v3",
    )


def notification(kind, details, package=PACKAGE):
    return {
        "message": {
            "data": b64encode(
                json.dumps({"packageName": package, kind: details}).encode()
            ).decode()
        }
    }


async def test_signed_jwt_access_token_and_verified_play_entitlement(
    play_receiver, caplog
):
    caplog.set_level(logging.DEBUG)
    stub = play_receiver
    provider = provider_for(stub)
    try:
        valid = await provider.verify_purchase(stub.receipt, PRODUCT)
        assert valid["productId"] == PRODUCT and valid["transactionId"] == stub.order
        assert valid["autoRenews"] is True
        assert bool(stub.receipt not in repr(valid))
        assert stub.acknowledgements == 1
        assert await provider.verify_purchase(stub.receipt, "unrelated") is None
        stub.play_state = "SUBSCRIPTION_STATE_PENDING"
        assert await provider.verify_purchase(stub.receipt, PRODUCT) is None
        assert stub.acknowledgements == 1
        stub.play_state = "SUBSCRIPTION_STATE_CANCELED"
        stub.fail_ack = True
        assert (await provider.verify_purchase(stub.receipt, PRODUCT))[
            "autoRenews"
        ] is False
        stub.expires = datetime.now(UTC) - timedelta(seconds=5)
        assert await provider.verify_purchase(stub.receipt, PRODUCT) is None
        assert stub.auth_count == 1
    finally:
        await provider.close()
    assert bool(stub.receipt not in caplog.text and stub.bearer not in caplog.text)


async def test_one_time_and_voided_notifications(play_receiver, monkeypatch):
    stub = play_receiver
    provider = provider_for(stub)
    try:
        detail = {"notificationType": 1, "sku": "coins", "purchaseToken": stub.receipt}
        assert (
            await provider.parse_notification(
                notification("oneTimeProductNotification", detail, "wrong.package")
            )
            is None
        )
        recently_purchased = await provider.parse_notification(
            notification("oneTimeProductNotification", detail)
        )
        assert recently_purchased == {
            "type": "purchased",
            "productId": "coins",
            "transactionId": "one-time-order",
        }
        assert stub.product_acknowledgements == 1
        assert (
            await provider.parse_notification(
                notification(
                    "oneTimeProductNotification", {**detail, "notificationType": 2}
                )
            )
            is None
        )
        stub.purchase_state = 1
        assert (
            await provider.parse_notification(
                notification(
                    "oneTimeProductNotification", {**detail, "notificationType": 2}
                )
            )
        )["type"] == "canceled"
        voided = await provider.parse_notification(
            notification(
                "voidedPurchaseNotification",
                {"purchaseToken": stub.receipt, "orderId": "one-time-order"},
            )
        )
        assert voided == {"type": "refund", "transactionId": "one-time-order"}
        assert await provider.parse_notification({"message": {"data": "%%%"}}) is None
    finally:
        await provider.close()
    monkeypatch.delenv("GOOGLE_API_SERVICE_KEY_OBJECT", raising=False)
    with pytest.raises(ApiError) as config:
        await GooglePlayPayments(package_name=PACKAGE).verify_purchase(
            "unconfigured", PRODUCT
        )
    assert config.value.status == 503 and config.value.key == "config.notConfigured"


async def test_rtdn_routes_preserve_owner_across_renewals(
    resource_database, play_receiver, monkeypatch
):
    stub = play_receiver
    provider = provider_for(stub)
    signing = token_urlsafe(32)
    key = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", key)
    monkeypatch.setenv("JWT_PUBLIC_KEY", key)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    monkeypatch.setenv("PAYMENT_NOTIFICATION_SECRET", signing)
    monkeypatch.setenv("PAYMENT_NOTIFICATION_REQUIRE_SECRET", "true")
    app = from_environment(
        resource_database,
        [USER, PAYMENT],
        named_providers={"payments": {"google": provider}},
    )
    plans = app.state.bonds.get("plans")
    plans.register_plans(
        {
            "monthly": {
                **plans.find_plan("googleMonthly"),
                "planKey": "monthly",
                "platformProductId": PRODUCT,
            }
        }
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        created = await client.post(
            "/api/users",
            json={"email": "play@example.test", "password": "validpassword"},
        )
        assert created.status_code == 201
        user = created.json()
        identifier = user["user"]["id"]
        auth = {"Authorization": f"Bearer {user['accessToken']}"}
        target = f"/api/users/{identifier}"
        verify = await client.post(
            f"{target}/verify-payment/google",
            headers=auth,
            json={"receipt": stub.receipt, "planKey": "monthly"},
        )
        assert verify.status_code == 200
        assert verify.json()["props"]["planKey"] == "monthly"
        previous_expiry = verify.json()["props"]["planExpiresAt"]
        stub.order += "..1"
        stub.expires += timedelta(days=31)
        event = notification(
            "subscriptionNotification",
            {
                "notificationType": 2,
                "purchaseToken": stub.receipt,
                "subscriptionId": PRODUCT,
            },
        )
        url = "/api/users/payment-notification/google"
        assert (await client.post(url, json=event)).status_code == 401
        header = {"X-Payment-Notification-Secret": signing}
        assert (await client.post(url, headers=header, json=event)).status_code == 200
        props = (await client.get(target, headers=auth)).json()["props"]
        assert props["planExpiresAt"] > previous_expiry
        records = app.state.bonds.get("paymentRecords")
        assert await records.find_by_transaction("google", stub.order) == {
            "userId": identifier
        }
        refund = notification(
            "voidedPurchaseNotification",
            {"purchaseToken": stub.receipt, "orderId": stub.order},
        )
        assert (await client.post(url, headers=header, json=refund)).status_code == 200
        assert (await client.get(target, headers=auth)).json()["props"]["planKey"] == ""
