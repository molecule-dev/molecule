"""Dropbox Sign and Stripe Identity request and callback contracts."""

import hmac
import json
import secrets
from base64 import b64encode
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.esign_hellosign import HelloSign
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.kyc_stripe_identity import StripeIdentity
from molecule_api.bonds.stripe_webhooks import sign_webhook
from molecule_api.esign import Esign
from molecule_api.kyc import Kyc

_PDF = b"%PDF-1.5\nfixture\x00\xfe"
_REQUEST = {
    "signature_request_id": "sig/id",
    "is_complete": True,
    "signatures": [
        {
            "signer_name": "Example One",
            "signer_email_address": "one@example.org",
            "status_code": "awaiting_signature",
        },
        {
            "signer_name": "Example Two",
            "signer_email_address": "two@example.org",
            "signer_role": "Approver",
            "status_code": "signed",
            "signed_at": 1800000000,
        },
    ],
}
_KYC_PATH = "/v1/identity/verification_sessions"
_KYC_SESSION = {
    "id": "verify/id",
    "status": "requires_action",
    "type": "document",
    "last_error": {"code": "document_expired", "reason": "Document expired"},
}


@pytest.fixture
def account_api():
    auth = secrets.token_urlsafe(20)
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _dispatch(self, path, content, kind):
            if path.startswith("/v3/"):
                if (
                    self.headers.get("Authorization")
                    != "Basic " + b64encode((auth + ":").encode()).decode()
                ):
                    return 401, {"error": "Wrong authentication"}
                if path.endswith(("/send", "/send_with_template")):
                    if kind.startswith("multipart/form-data"):
                        envelope = (
                            f"Content-Type: {kind}\r\nMIME-Version: 1.0\r\n\r\n".encode()
                            + content
                        )
                        multi = BytesParser(policy=policy.default).parsebytes(envelope)
                        body = {
                            part.get_param("name", header="Content-Disposition"): (
                                part.get_filename(),
                                part.get_payload(decode=True),
                            )
                            for part in multi.iter_parts()
                        }
                    else:
                        body = json.loads(content)
                    seen.append((self.command, path, body))
                    return 200, {"signature_request": _REQUEST}
                seen.append((self.command, self.path, None))
                if path.endswith("/files/sig%2Fid"):
                    return 200, _PDF
                if path.endswith("/cancel/sig%2Fid"):
                    return 204, None
                if path.endswith("/sig%2Fid"):
                    return 200, {"signature_request": _REQUEST}
                return 404, {"error": auth}
            if (
                self.headers.get("Authorization") != "Bearer " + auth
                or self.headers.get("Stripe-Version") != "2024-06-20"
            ):
                return 401, {"error": "Wrong authentication or API version"}
            seen.append((self.command, path, parse_qs(content.decode()), kind))
            if path == _KYC_PATH:
                return 200, {
                    **_KYC_SESSION,
                    "url": "https://example.org/verify",
                    "expires_at": 1800000000,
                    "client_secret": auth,
                }
            if path == _KYC_PATH + "/verify%2Fid":
                return 200, _KYC_SESSION
            if path == _KYC_PATH + "/verify%2Fid/cancel":
                return 200, {
                    "id": _KYC_SESSION["id"],
                    "status": "canceled",
                    "type": "document",
                }
            return 404, {"error": {"code": auth}}

        def _handle(self):
            path = urlsplit(self.path).path
            payload = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            status, raw = self._dispatch(
                path, payload, self.headers.get("Content-Type", "")
            )
            body = (
                raw
                if isinstance(raw, bytes)
                else json.dumps(raw).encode()
                if raw is not None
                else b""
            )
            self.send_response(status)
            self.send_header(
                "Content-Type",
                "application/pdf" if isinstance(raw, bytes) else "application/json",
            )
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = _handle

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", auth, seen
        finally:
            server.shutdown()
            thread.join()


async def test_hellosign_documents_lifecycle_and_authenticated_events(
    account_api, monkeypatch
):
    url, auth, seen = account_api
    monkeypatch.setenv("HELLOSIGN_API_KEY", auth)
    monkeypatch.setenv("HELLOSIGN_API_URL", url + "/v3")
    provider = HelloSign.from_environment()
    esign = Esign(BondRegistry())
    esign.set_provider(provider)
    request = {
        "title": "API fixture",
        "message": "Sign the fixture",
        "signers": [{"name": "Signer", "email": "one@example.org"}],
        "ccs": ["copy@example.org"],
    }
    try:
        created = await esign.create_signature_request({**request, "document": _PDF})
        assert created["id"] == "sig/id" and created["status"] == "signed"
        assert created["signedAt"] == "2027-01-15T08:00:00.000Z"
        assert [signer["status"] for signer in created["signers"]] == [
            "pending",
            "signed",
        ]
        assert seen[-1][2]["file[0]"] == ("document.pdf", _PDF)
        assert seen[-1][2]["signers[0][email_address]"] == (None, b"one@example.org")
        await esign.create_signature_request(
            {**request, "document": {"url": "https://example.org/document.pdf"}}
        )
        assert seen[-1][2]["file_url"] == ["https://example.org/document.pdf"]
        await esign.create_signature_request(
            {
                **request,
                "document": {
                    "templateId": "template-id",
                    "prefill": {"reviewed": True},
                },
            }
        )
        assert seen[-1][1] == "/v3/signature_request/send_with_template"
        assert seen[-1][2]["custom_fields"] == [{"name": "reviewed", "value": True}]
        assert seen[-1][2]["signers"][0]["role"] == "Signer 1"
        assert await esign.get_signature_request("sig/id") == created
        await esign.cancel_signature_request("sig/id")
        assert seen[-1] == ("POST", "/v3/signature_request/cancel/sig%2Fid", None)
        assert await esign.get_signed_document("sig/id") == _PDF
        assert seen[-1][1].endswith("sig%2Fid?file_type=pdf")
        with pytest.raises(VendorError) as refused:
            await esign.get_signature_request("missing")
        assert refused.value.status == 404 and auth not in str(refused.value)

        event_type = "signature_request_canceled"
        stamp = "1800000000"
        digest = hmac.digest(
            auth.encode(), (stamp + event_type).encode(), "sha256"
        ).hex()
        webhook = {
            "event": {
                "event_time": stamp,
                "event_type": event_type,
                "event_hash": digest,
                "event_metadata": {"related_signature_id": "fixture"},
            },
            "signature_request": _REQUEST,
        }
        verified = await esign.process_webhook({}, {"json": json.dumps(webhook)})
        assert verified == {
            "type": "signature_request_cancelled",
            "signatureRequestId": "sig/id",
            "signerEmail": "two@example.org",
            "raw": webhook,
        }
        webhook["event"]["event_type"] = "signature_request_signed"
        with pytest.raises(ValueError, match="verification failed"):
            await esign.process_webhook({}, webhook)
    finally:
        await provider.close()


async def test_stripe_identity_sessions_and_raw_webhook_verification(
    account_api, monkeypatch
):
    url, auth, seen = account_api
    secret = secrets.token_urlsafe(20)
    monkeypatch.setenv("STRIPE_SECRET_KEY", auth)
    monkeypatch.setenv("STRIPE_IDENTITY_WEBHOOK_SECRET", secret)
    now = 1800000000
    provider = StripeIdentity(api_base_url=url, clock=lambda: now)
    kyc = Kyc(BondRegistry())
    kyc.set_provider(provider)
    try:
        created = await kyc.create_verification_session(
            {
                "userId": "account-1",
                "type": "document",
                "returnUrl": "https://example.org/return",
                "metadata": {
                    "molecule_user_id": "wrong-account",
                    "molecule_verification_type": "address",
                    "reference": "demo",
                },
            }
        )
        assert created == {
            "sessionId": "verify/id",
            "url": "https://example.org/verify",
            "expiresAt": 1800000000000,
        }
        assert seen[-1] == (
            "POST",
            _KYC_PATH,
            {
                "type": ["document"],
                "metadata[molecule_user_id]": ["account-1"],
                "metadata[molecule_verification_type]": ["document"],
                "metadata[reference]": ["demo"],
                "return_url": ["https://example.org/return"],
            },
            "application/x-www-form-urlencoded",
        )
        status = await kyc.get_verification_status(created["sessionId"])
        assert status == {
            "sessionId": "verify/id",
            "status": "requires_input",
            "type": "document",
            "lastErrorCode": "document_expired",
            "lastErrorReason": "Document expired",
        }
        assert (await kyc.cancel_verification_session(created["sessionId"]))[
            "status"
        ] == "canceled"
        assert seen[-1][:2] == ("POST", _KYC_PATH + "/verify%2Fid/cancel")
        with pytest.raises(VendorError) as rejected:
            await kyc.get_verification_status("missing")
        assert rejected.value.status == 404 and auth not in str(rejected.value)

        event = {
            "type": "identity.verification_session.requires_input",
            "data": {
                "object": {
                    **_KYC_SESSION,
                    "metadata": {"molecule_user_id": "account-1", "reference": "demo"},
                }
            },
        }
        body = json.dumps(event).encode()
        signature = sign_webhook(body, secret, now)
        verified = await kyc.process_webhook({"Stripe-Signature": [signature]}, body)
        assert verified == {
            "type": "verification.requires_input",
            "sessionId": "verify/id",
            "userId": "account-1",
            "verificationType": "document",
            "lastErrorCode": "document_expired",
            "lastErrorReason": "Document expired",
            "metadata": {"molecule_user_id": "account-1", "reference": "demo"},
            "raw": event,
        }
        with pytest.raises(ValueError, match="signature rejected"):
            await kyc.process_webhook({"Stripe-Signature": signature}, body + b" ")
        old = sign_webhook(body, secret, now - 301)
        with pytest.raises(ValueError, match="signature rejected"):
            await kyc.process_webhook({"Stripe-Signature": old}, body)
        event["type"] = "identity.verification_session.created"
        unsupported = json.dumps(event).encode()
        with pytest.raises(ValueError, match="unsupported"):
            await kyc.process_webhook(
                {"Stripe-Signature": sign_webhook(unsupported, secret, now)},
                unsupported,
            )
    finally:
        await provider.close()
