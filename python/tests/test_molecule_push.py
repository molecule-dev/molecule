"""Check hosted push delivery and public key discovery through loopback HTTP."""

import asyncio
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.bonds.molecule_push import MoleculePush
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.push_notifications import PushDeliveryError


def _subscription(path):
    return {
        "endpoint": f"https://push.example.test/{path}",
        "keys": {"p256dh": uuid4().hex, "auth": uuid4().hex},
    }


async def test_molecule_push_http_contract_and_retryable_key_cache(
    caplog, run_original_provider
):
    credential = uuid4().hex
    received = []
    key_requests = 0

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            nonlocal key_requests
            status, options = 200, {}
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            authenticated = self.headers.get("Authorization") == f"Bearer {credential}"
            received.append((self.path, authenticated, data))
            if not authenticated:
                status, payload = 401, {"errorKey": "hostedServices.error.tokenInvalid"}
            elif self.path.endswith("/vapid-key"):
                key_requests += 1
                if key_requests == 1:
                    status, payload = (
                        503,
                        {"errorKey": "broker.error.disabled", "error": credential},
                    )
                else:
                    payload = {"publicKey": "example-public"}
            else:
                target = data["subscription"]["endpoint"]
                if target.endswith("/ratelimit"):
                    status = 429
                    options = {"Retry-After": "3"}
                    payload = {
                        "errorKey": "broker.error.rateLimited",
                        "error": credential,
                    }
                elif target.endswith("/invalid-response"):
                    payload = {"invalid": credential}
                elif target.endswith("/gone"):
                    payload = {
                        "statusCode": 410,
                        "headers": {},
                        "body": "Endpoint gone",
                    }
                else:
                    payload = {
                        "statusCode": 201,
                        "headers": {"x-result": "queued"},
                        "body": "",
                    }
            self.send_response(status)
            for name, value in options.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as stub:
        worker = Thread(
            target=stub.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            base = f"http://127.0.0.1:{stub.server_port}/services"
            push = MoleculePush(api_key=credential, services_url=base)
            assert push.get_public_key() is None
            refusals = await asyncio.gather(
                push.fetch_public_key(),
                push.fetch_public_key(),
                return_exceptions=True,
            )
            assert key_requests == 1
            assert all(
                isinstance(error, MoleculeServiceError)
                and (error.status, error.error_key) == (503, "broker.error.disabled")
                for error in refusals
            )
            assert (
                await asyncio.gather(
                    push.fetch_public_key(),
                    push.fetch_public_key(),
                    push.fetch_public_key(),
                )
                == ["example-public"] * 3
            )
            assert key_requests == 2 and push.get_public_key() == "example-public"

            one, expired = _subscription("one"), _subscription("gone")
            payload = {"title": "Updates", "options": {"body": "A sample notification"}}
            options = {"ttl": 0, "urgency": "high", "topic": "updates"}
            results = await push.send_many([one, expired], payload, options)
            assert results[0]["result"]["statusCode"] == 201
            error = results[1]["error"]
            assert isinstance(error, PushDeliveryError) and error.status_code == 410
            delivered = [
                record
                for record in received
                if record[0] == "/services/push/send"
                and record[2]["subscription"]["endpoint"].endswith("/one")
            ]
            assert len(delivered) == 1 and delivered[0][1]
            if delivered[0][2]["subscription"] != one:
                raise AssertionError(
                    "The hosted push request changed subscription material"
                )
            assert (
                delivered[0][2]["options"] == options
                and delivered[0][2]["payload"] == payload
            )
            with pytest.raises(MoleculeServiceError) as limited:
                await push.send(_subscription("ratelimit"), payload)
            assert (
                limited.value.status == 429 and limited.value.retry_after_seconds == 3
            )
            assert limited.value.error_key == "broker.error.rateLimited"
            with pytest.raises(MoleculeServiceError, match="invalid delivery status"):
                await push.send(_subscription("invalid-response"), payload)
            before = len(received)
            with pytest.raises(
                MoleculeServiceError, match="limited|exceeded"
            ) as size_error:
                await push.send(one, {"title": "é" * 3072})
            assert (
                size_error.value.status == 413
                and size_error.value.error_key == "hostedServices.error.inputTooLarge"
            )
            with pytest.raises(
                MoleculeServiceError, match="requires both browser keys"
            ):
                await push.send({"endpoint": one["endpoint"], "keys": {}}, payload)
            with pytest.raises(MoleculeServiceError, match="Set MOLECULE_API_KEY"):
                await MoleculePush(api_key="", services_url=base).fetch_public_key()
            with pytest.raises(MoleculeServiceError, match="own VAPID identity"):
                push.generate_vapid_keys()
            assert len(received) == before
            if (
                credential in caplog.text
                or any(credential in str(refusal) for refusal in refusals)
                or credential in str(limited.value)
            ):
                raise AssertionError(
                    "The hosted push bond exposed a private credential"
                )
            if fixtures := os.getenv("MOLECULE_TEST_HOSTED_JS_DIR"):
                received.clear()
                key_requests = 0
                reference = await run_original_provider(
                    "bonds/push-notifications/molecule",
                    """
                    const subject = new provider.MoleculePushProvider({
                      servicesUrl: data.services, apiKey: data.key,
                    });
                    const result = {
                      initial: subject.getPublicKey() ?? null,
                      refused: (await Promise.allSettled([
                        subject.fetchPublicKey(), subject.fetchPublicKey(),
                      ])).map(entry => [entry.reason.status, entry.reason.errorKey]),
                    };
                    result.keys = await Promise.all([subject.fetchPublicKey(), subject.fetchPublicKey()]);
                    result.cached = subject.getPublicKey();
                    result.delivery = (
                      await subject.sendMany(data.subscriptions, data.payload, data.options)
                    ).map(entry => entry.result ?? {
                      status: entry.error.statusCode,
                      headers: entry.error.headers,
                      body: entry.error.body,
                    });
                    process.stdout.write(JSON.stringify(result));
                    """,
                    {
                        "services": base,
                        "key": credential,
                        "subscriptions": [one, expired],
                        "payload": payload,
                        "options": options,
                    },
                    fixtures=(fixtures,),
                )
                assert key_requests == 2
                assert reference == {
                    "initial": None,
                    "refused": [[503, "broker.error.disabled"]] * 2,
                    "keys": ["example-public"] * 2,
                    "cached": "example-public",
                    "delivery": [
                        results[0]["result"],
                        {
                            "status": error.status_code,
                            "headers": error.headers,
                            "body": error.body,
                        },
                    ],
                }
                assert [path for path, _, _ in received] == [
                    "/services/push/vapid-key",
                    "/services/push/vapid-key",
                    "/services/push/send",
                    "/services/push/send",
                ]
                assert all(authorized for _, authorized, _ in received)
                expected = {
                    sub["endpoint"]: {
                        "subscription": sub,
                        "payload": payload,
                        "options": options,
                    }
                    for sub in (one, expired)
                }
                if {
                    body["subscription"]["endpoint"]: body
                    for _, _, body in received[2:]
                } != expected:
                    raise AssertionError(
                        "The original push bond sent different fixture subscriptions"
                    )
        finally:
            stub.shutdown()
            worker.join()


def test_molecule_push_routes_project_credentials_only_to_allowed_urls():
    for url in (
        "http://public.example.test/services",
        "http://192.0.2.5/services",
        "public.example.test",
    ):
        with pytest.raises(ValueError, match="requires HTTPS"):
            MoleculePush(api_key=uuid4().hex, services_url=url)
    for url in (
        "https://push.example.test/services",
        "http://10.0.0.1/services",
        "http://host.docker.internal:3333/services",
    ):
        assert MoleculePush(api_key="", services_url=url).get_public_key() is None
