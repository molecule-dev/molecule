"""Verify Web Push encryption, VAPID claims, and delivery status on a local receiver."""

import json
from base64 import urlsafe_b64decode, urlsafe_b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from os import urandom
from threading import Thread
from urllib.parse import urlsplit

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from molecule_api.bonds.private_endpoint import PrivateEndpoint
from molecule_api.http import ApiError
from molecule_api.push_notifications import PushDeliveryError, VapidConfig


@pytest.fixture
def web_push_class():
    pytest.importorskip("http_ece")
    from molecule_api.bonds.web_push import WebPush

    return WebPush


def _b64(raw):
    return urlsafe_b64encode(raw).decode().rstrip("=")


def _unb64(raw):
    return urlsafe_b64decode(raw + "=" * (-len(raw) % 4))


async def test_web_push_encrypted_wire_and_vapid_interoperate(
    web_push_class, monkeypatch
):
    import http_ece

    browser = ec.generate_private_key(ec.SECP256R1())
    raw_browser_key = browser.public_key().public_bytes(
        Encoding.X962, PublicFormat.UncompressedPoint
    )
    auth = urandom(16)
    seen = []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            seen.append((self.path, dict(self.headers.items()), body))
            if self.path == "/expired":
                self.send_response(410)
                self.end_headers()
                self.wfile.write(b"Subscription expired")
            else:
                self.send_response(201)
                self.send_header("X-Delivery-Status", "queued")
                self.end_headers()

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as receiver:
        worker = Thread(
            target=receiver.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        wire = PrivateEndpoint(5)

        class LoopbackTransport:
            async def post_response(self, url, body, headers, timeout):
                return await wire.post(
                    f"http://127.0.0.1:{receiver.server_port}{urlsplit(url).path}",
                    body,
                    headers,
                )

            async def close(self):
                await wire.close()

        clock = 1_764_547_200
        push = web_push_class(transport=LoopbackTransport(), clock=lambda: clock)
        try:
            keys = push.generate_vapid_keys()
            monkeypatch.setenv("VAPID_EMAIL", "mailto:push@example.test")
            monkeypatch.setenv("VAPID_PUBLIC_KEY", keys.public_key)
            monkeypatch.setenv("VAPID_PRIVATE_KEY", keys.private_key)
            assert push.get_public_key() == keys.public_key
            settings = {"ttl": 0, "urgency": "high", "topic": "news_01"}
            subscription = {
                "endpoint": "https://push.example.test/subscriber",
                "keys": {"p256dh": _b64(raw_browser_key), "auth": _b64(auth)},
            }
            payload = {
                "title": "Tere hedgehog 🦔",
                "options": {"body": "Updates", "tag": "news"},
            }
            result = await push.send(subscription, payload, settings)
            assert (
                result["statusCode"] == 201
                and result["headers"]["x-delivery-status"] == "queued"
            )
            path, headers, encrypted = seen[0]
            assert path == "/subscriber"
            assert (
                headers["TTL"] == "0"
                and headers["Urgency"] == "high"
                and headers["Topic"] == "news_01"
            )
            assert headers["Content-Encoding"] == "aes128gcm"
            decoded = http_ece.decrypt(
                encrypted, private_key=browser, auth_secret=auth, version="aes128gcm"
            )
            assert json.loads(decoded) == payload
            assert payload["title"].encode() not in encrypted
            authorization, public_key = (
                headers["Authorization"].removeprefix("vapid t=").split(", k=")
            )
            assert public_key == keys.public_key
            claims = jwt.decode(
                authorization,
                ec.EllipticCurvePublicKey.from_encoded_point(
                    ec.SECP256R1(), _unb64(public_key)
                ),
                algorithms=["ES256"],
                audience="https://push.example.test",
                options={"verify_exp": False},
            )
            assert (
                claims["sub"] == "mailto:push@example.test"
                and claims["exp"] == clock + 43_200
            )

            outcomes = await push.send_many(
                [
                    subscription,
                    {**subscription, "endpoint": "https://push.example.test/expired"},
                ],
                payload,
            )
            assert outcomes[0]["result"]["statusCode"] == 201
            error = outcomes[1]["error"]
            assert isinstance(error, PushDeliveryError) and error.status_code == 410
            assert all(headers["TTL"] == "2419200" for _, headers, _ in seen[1:])
            with pytest.raises(ValueError, match="Web Push topic"):
                await push.send(subscription, payload, {"topic": "non-base64!"})
            with pytest.raises(ValueError, match="nonnegative integer"):
                await push.send(subscription, payload, {"ttl": -1})
            assert len(seen) == 3
        finally:
            await push.close()
            receiver.shutdown()
            worker.join()


async def test_web_push_rejects_unconfigured_and_nonpublic_delivery(
    web_push_class, monkeypatch
):
    for env in ("VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_EMAIL"):
        monkeypatch.delenv(env, raising=False)
    push = web_push_class()
    browser = ec.generate_private_key(ec.SECP256R1())
    subscription = {
        "endpoint": "https://127.0.0.1/local",
        "keys": {
            "p256dh": _b64(
                browser.public_key().public_bytes(
                    Encoding.X962, PublicFormat.UncompressedPoint
                )
            ),
            "auth": _b64(urandom(16)),
        },
    }
    try:
        with pytest.raises(ApiError, match="Set VAPID_EMAIL"):
            await push.send(subscription, {"title": "Sample"})
        keys = push.generate_vapid_keys()
        other = push.generate_vapid_keys()
        with pytest.raises(ValueError, match="matching P-256 key pair"):
            push.configure(
                VapidConfig(keys.public_key, other.private_key, "push@example.test")
            )
        push.configure(
            VapidConfig(keys.public_key, keys.private_key, "https://example.test/push")
        )
        with pytest.raises(RuntimeError, match="Web Push delivery failed"):
            await push.send(subscription, {"title": "Sample"})
        with pytest.raises(ValueError, match="HTTPS URL without credentials"):
            await push.send(
                {**subscription, "endpoint": "http://push.example.test/plain"},
                {"title": "Sample"},
            )
    finally:
        await push.close()
