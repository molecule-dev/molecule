"""Exercise Apple receipts locally and verify signed notifications with a test PKI."""

import asyncio
import json
import logging
import os
from base64 import b64encode
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from time import time

import jwt
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from molecule_api.bonds.apple_iap_payments import (
    AppleIapPayments,
    describe_apple_status,
    get_auto_renew_status,
    is_subscription_active,
    latest_subscription,
    normalize_subscription,
)
from molecule_api.bonds.apple_iap_signatures import (
    AppleSigningError,
    apple_signing_root,
    verify_apple_jws,
)
from molecule_api.http import ApiError

BUNDLE = "test.molecule.store"
PRODUCT = "com.example.monthly"


@dataclass
class ReceiptReceiver:
    secret: str = field(repr=False)
    receipt: str = field(repr=False)
    origin: str = ""
    requests: list[str] = field(default_factory=list)
    canceled: bool = False
    sandbox: bool = False
    bundle: str = BUNDLE
    expires_ms: int = field(default_factory=lambda: int((time() + 3600) * 1000))


@pytest.fixture
async def apple_receipt_stub(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    stub = ReceiptReceiver(token_urlsafe(32), token_urlsafe(32))

    async def receive(reader, writer):
        try:
            lines = (await reader.readuntil(b"\r\n\r\n")).decode().split("\r\n")
            method, path, _ = lines[0].split(" ", 2)
            headers = {
                name.lower(): value
                for name, value in (line.split(": ", 1) for line in lines[1:] if line)
            }
            body = json.loads(await reader.readexactly(int(headers["content-length"])))
            status = 200
            if (
                method != "POST"
                or body.get("password") != stub.secret
                or not body.get("exclude-old-transactions")
            ):
                result = {"status": 21004}
            elif body.get("receipt-data") != stub.receipt:
                result = {"status": 21002}
            elif path == "/production" and stub.sandbox:
                stub.requests.append(path)
                result = {"status": 21007}
            elif path in {"/production", "/sandbox"}:
                stub.requests.append(path)
                primary = {
                    "product_id": PRODUCT,
                    "original_transaction_id": "original-purchase",
                    "transaction_id": "current-purchase",
                    "expires_date_ms": str(stub.expires_ms),
                    "purchase_date_ms": str(stub.expires_ms - 90_000_000),
                    "is_trial_period": "true",
                }
                if stub.canceled:
                    primary["cancellation_date_ms"] = str(int(time() * 1000))
                result = {
                    "status": 0,
                    "environment": "Sandbox" if path == "/sandbox" else "Production",
                    "receipt": {"bundle_id": stub.bundle},
                    "latest_receipt_info": [
                        {
                            **primary,
                            "product_id": "old-product",
                            "expires_date_ms": "1000",
                        },
                        primary,
                    ],
                    "pending_renewal_info": [
                        {
                            "original_transaction_id": "original-purchase",
                            "auto_renew_status": "0",
                        }
                    ],
                }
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

    server = await asyncio.start_server(receive, "127.0.0.1", 0)
    async with server:
        stub.origin = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
        yield stub


def _provider(stub, *, allow_sandbox=False):
    return AppleIapPayments(
        shared_secret=stub.secret,
        bundle_id=BUNDLE,
        production_url=f"{stub.origin}/production",
        sandbox_url=f"{stub.origin}/sandbox",
        allow_sandbox=allow_sandbox,
    )


async def test_legacy_receipt_verification_and_sandbox_opt_in(
    apple_receipt_stub, caplog, monkeypatch
):
    caplog.set_level(logging.DEBUG)
    stub = apple_receipt_stub
    production = _provider(stub)
    developer = _provider(stub, allow_sandbox=True)
    try:
        verified = await production.verify_receipt(stub.receipt, PRODUCT)
        assert (
            verified["productId"] == PRODUCT
            and verified["transactionId"] == "original-purchase"
        )
        assert verified["autoRenews"] is False
        assert await production.verify_receipt(stub.receipt, "old-product") is None
        assert await production.verify_receipt(stub.receipt + "x", PRODUCT) is None
        stub.bundle = "other.app"
        assert await production.verify_receipt(stub.receipt, PRODUCT) is None
        stub.bundle = BUNDLE
        legacy = {
            "notification_type": "DID_RENEW",
            "unified_receipt": {"latest_receipt": stub.receipt},
        }
        assert (await production.parse_notification(legacy))["productId"] == PRODUCT
        assert (
            await production.parse_notification(
                {**legacy, "notification_type": "REFUND"}
            )
            is None
        )
        stub.canceled = True
        assert await production.verify_receipt(stub.receipt, PRODUCT) is None
        assert (
            await production.parse_notification(
                {**legacy, "notification_type": "REFUND"}
            )
        )["type"] == "refund"
        stub.canceled = False
        stub.sandbox = True
        assert await production.verify_receipt(stub.receipt, PRODUCT) is None
        assert stub.requests[-1:] == ["/production"]
        assert await developer.verify_receipt(stub.receipt, PRODUCT) is not None
        assert stub.requests[-2:] == ["/production", "/sandbox"]
    finally:
        await production.close()
        await developer.close()
    assert bool(stub.secret not in caplog.text and stub.receipt not in caplog.text)
    monkeypatch.delenv("APPLE_SHARED_SECRET", raising=False)
    with pytest.raises(ApiError) as missing:
        await AppleIapPayments().verify_receipt("local-receipt", PRODUCT)
    assert missing.value.status == 503 and missing.value.key == "config.notConfigured"


async def test_original_apple_receipt_and_normalization_match_python(
    apple_receipt_stub, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixture:
        pytest.skip("The pinned original Apple payment dependencies are unavailable")
    stub = apple_receipt_stub
    stub.sandbox = True
    provider = _provider(stub, allow_sandbox=True)
    default = _provider(stub)
    try:
        assert await default.verify_receipt(stub.receipt, PRODUCT) is None
        response = await provider.verify_apple_receipt(stub.receipt)
        primary = latest_subscription(response)
        assert primary is not None
        original = await run_original_provider(
            "bonds/payments/apple",
            """
            process.env.APPLE_SHARED_SECRET = data.secret;
            process.env.APPLE_IAP_BUNDLE_ID = data.bundle;
            const originalFetch = globalThis.fetch;
            globalThis.fetch = (target, init) => {
              const hostname = new URL(target).hostname;
              const endpoints = {'buy.itunes.apple.com': '/production',
                'sandbox.itunes.apple.com': '/sandbox'};
              if (!endpoints[hostname]) throw new Error('Unexpected App Store host');
              return originalFetch(data.origin + endpoints[hostname], init);
            };
            const holder = provider.paymentProvider;
            const rejectedSandbox = await holder.verifyReceipt(data.receipt, data.product);
            process.env.APPLE_ALLOW_SANDBOX_RECEIPTS = 'true';
            const response = await provider.verifyReceipt(data.receipt);
            const primary = provider.getLatestSubscription(response);
            const answer = {
              rejectedSandbox, response, primary,
              statusMessages: data.statuses.map(provider.describeAppleStatus),
              active: provider.isSubscriptionActive(primary),
              renew: provider.getAutoRenewStatus(response, primary.original_transaction_id),
              trial: provider.normalizeSubscription(primary, response),
              verified: await holder.verifyReceipt(data.receipt, data.product),
              wrongProduct: await holder.verifyReceipt(data.receipt, 'other-product'),
              v1: await holder.parseNotification({notification_type: 'DID_RENEW',
                unified_receipt: {latest_receipt: data.receipt}}),
            };
            process.env.APPLE_IAP_BUNDLE_ID = 'another.apps.bundle';
            answer.wrongBundle = await holder.verifyReceipt(data.receipt, data.product);
            delete process.env.APPLE_SHARED_SECRET;
            try { await holder.verifyReceipt(data.receipt, data.product);
                  answer.missingKey = false; }
            catch (error) { answer.missingKey = error.code === 'config.notConfigured'
                || error.name === 'ConfigNotConfiguredError'
                || error.message.includes('APPLE_SHARED_SECRET'); }
            console.log(JSON.stringify(answer));
            """,
            {
                "secret": stub.secret,
                "bundle": BUNDLE,
                "origin": stub.origin,
                "receipt": stub.receipt,
                "product": PRODUCT,
                "statuses": list(range(21000, 21012)),
            },
            fixtures=[fixture],
        )
        assert original == {
            "rejectedSandbox": None,
            "response": response,
            "primary": primary,
            "statusMessages": [
                describe_apple_status(status) for status in range(21000, 21012)
            ],
            "active": is_subscription_active(primary),
            "renew": get_auto_renew_status(response, "original-purchase"),
            "trial": normalize_subscription(primary, response),
            "verified": await provider.verify_receipt(stub.receipt, PRODUCT),
            "wrongProduct": await provider.verify_receipt(
                stub.receipt, "other-product"
            ),
            "v1": await provider.parse_notification(
                {
                    "notification_type": "DID_RENEW",
                    "unified_receipt": {"latest_receipt": stub.receipt},
                }
            ),
            "wrongBundle": None,
            "missingKey": True,
        }
    finally:
        await provider.close()
        await default.close()


@dataclass
class SigningChain:
    root: x509.Certificate
    certificates: list[str] = field(repr=False)
    key: ec.EllipticCurvePrivateKey = field(repr=False)

    def sign(self, body, *, include_root=True):
        certificates = self.certificates if include_root else self.certificates[:2]
        return jwt.encode(body, self.key, "ES256", headers={"x5c": certificates})


def _certificate(
    name, current_key, issuer_name, issuer_key, now, *, ca=False, purpose=None
):
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, issuer_name)])
    builder = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(current_key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=2))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=not ca,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=ca,
                crl_sign=ca,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
    )
    if purpose:
        oid = x509.ObjectIdentifier(purpose)
        builder = builder.add_extension(
            x509.UnrecognizedExtension(oid, b"\x05\x00"), critical=False
        )
    return builder.sign(issuer_key, hashes.SHA256())


def _chain(*, app_store=True):
    now = datetime.now(UTC)
    root, issuer, leaf = (ec.generate_private_key(ec.SECP256R1()) for _ in range(3))
    root_certificate = _certificate(
        "Local test root", root, "Local test root", root, now, ca=True
    )
    issuer_certificate = _certificate(
        "Local Apple issuer",
        issuer,
        "Local test root",
        root,
        now,
        ca=True,
        purpose="1.2.840.113635.100.6.2.1",
    )
    leaf_certificate = _certificate(
        "Local Apple signing",
        leaf,
        "Local Apple issuer",
        issuer,
        now,
        purpose="1.2.840.113635.100.6.11.1" if app_store else None,
    )
    return SigningChain(
        root_certificate,
        [
            b64encode(cert.public_bytes(serialization.Encoding.DER)).decode()
            for cert in (leaf_certificate, issuer_certificate, root_certificate)
        ],
        leaf,
    )


async def test_signed_notifications_verify_all_trust_scopes(run_original_provider):
    chain, unrelated = _chain(), _chain()
    provider = AppleIapPayments(bundle_id=BUNDLE, signing_root=chain.root)
    expiry = int((time() + 3600) * 1000)
    transaction = {
        "originalTransactionId": "original-purchase",
        "productId": PRODUCT,
        "expiresDate": expiry,
        "bundleId": BUNDLE,
        "environment": "Production",
    }
    renewal = {"autoRenewStatus": 0, "originalTransactionId": "original-purchase"}
    outer = {
        "notificationType": "DID_RENEW",
        "data": {
            "bundleId": BUNDLE,
            "environment": "Production",
            "signedTransactionInfo": chain.sign(transaction, include_root=False),
            "signedRenewalInfo": chain.sign(renewal),
        },
    }
    signed = chain.sign(outer)
    normalized = await provider.parse_notification({"signedPayload": signed})
    assert (
        normalized["type"] == "renewed"
        and normalized["transactionId"] == "original-purchase"
    )
    assert normalized["productId"] == PRODUCT and normalized["autoRenews"] is False
    if fixture := os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"):
        wrong_environment = chain.sign(
            {**outer, "data": {**outer["data"], "environment": "Sandbox"}}
        )
        different_bundle = chain.sign(
            {**outer, "data": {**outer["data"], "bundleId": "test.other.store"}}
        )
        no_purpose = _chain(app_store=False)
        informational = chain.sign({**outer, "notificationType": "CONSUMPTION_REQUEST"})
        payloads = [signed, wrong_environment, different_bundle, informational]
        original = await run_original_provider(
            "bonds/payments/apple",
            """
            process.env.APPLE_IAP_BUNDLE_ID = data.bundle;
            const root = Buffer.from(data.root, 'base64');
            const parsed = data.payloads.map(payload => provider.parseV2Notification(payload, root));
            let acceptsOtherCertificatePurpose = false;
            try {
              provider.decodeAndVerifyJWS(data.otherPurpose, Buffer.from(data.otherRoot, 'base64'));
              acceptsOtherCertificatePurpose = true;
            } catch {}
            console.log(JSON.stringify({parsed, acceptsOtherCertificatePurpose}));
            """,
            {
                "bundle": BUNDLE,
                "root": chain.certificates[-1],
                "payloads": payloads,
                "otherPurpose": no_purpose.sign(transaction),
                "otherRoot": no_purpose.certificates[-1],
            },
            fixtures=[fixture],
        )
        expected = [
            await provider.parse_notification({"signedPayload": payload})
            for payload in payloads
        ]
        assert expected[-1] is None
        assert original == {"parsed": expected, "acceptsOtherCertificatePurpose": False}
    assert (
        await provider.parse_notification({"signedPayload": unrelated.sign(outer)})
        is None
    )
    altered = {
        **outer,
        "data": {**outer["data"], "signedTransactionInfo": unrelated.sign(transaction)},
    }
    assert (
        await provider.parse_notification({"signedPayload": chain.sign(altered)})
        is None
    )
    bad_bundle = {**outer, "data": {**outer["data"], "bundleId": "other.app"}}
    assert (
        await provider.parse_notification({"signedPayload": chain.sign(bad_bundle)})
        is None
    )
    sandbox = {**outer, "data": {**outer["data"], "environment": "Sandbox"}}
    assert (
        await provider.parse_notification({"signedPayload": chain.sign(sandbox)})
        is None
    )
    invalid_optional = {
        **outer,
        "data": {**outer["data"], "signedRenewalInfo": unrelated.sign(renewal)},
    }
    assert "autoRenews" not in await provider.parse_notification(
        {"signedPayload": chain.sign(invalid_optional)}
    )
    advice = {**outer, "notificationType": "CONSUMPTION_REQUEST"}
    assert (
        await provider.parse_notification({"signedPayload": chain.sign(advice)}) is None
    )
    expired = AppleIapPayments(
        bundle_id=BUNDLE, signing_root=chain.root, clock=lambda: time() + 3 * 86400
    )
    assert await expired.parse_notification({"signedPayload": signed}) is None
    not_store = _chain(app_store=False)
    with pytest.raises(AppleSigningError):
        verify_apple_jws(not_store.sign({"known": True}), not_store.root)
    with pytest.raises(AppleSigningError):
        verify_apple_jws(signed, apple_signing_root())
