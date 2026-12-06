"""Verify the egress relay wire contract with a local authenticated stub."""

import base64
import json
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import urlsplit

import pytest

from molecule_api.bonds.relay_http import (
    RELAY_CREDENTIAL_ENV,
    RELAY_URL_ENV,
    RelayError,
    RelayHttp,
)
from molecule_api.http_client import HttpError


@pytest.fixture
def relay():
    credential = f"test-project:{secrets.token_urlsafe(16)}"
    expected = "Basic " + base64.b64encode(credential.encode()).decode()
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def respond(self, status, headers=(), body=b""):
            self.send_response(status)
            for name, value in headers:
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            self.respond(200, body=b"direct")

        def do_POST(self):
            if self.headers.get("Authorization") != expected:
                self.respond(
                    401, [("X-Relay-Error", "1")], b'{"error":"Authentication failed"}'
                )
                return
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            destination = urlsplit(data["url"])
            headers = data["headers"]
            payload = data.get("bodyBase64")
            requests.append(
                {
                    "target": destination.path,
                    "method": data["method"],
                    "authorization": "authorization" in headers,
                    "apiKey": "x-api-key" in headers,
                    "contentType": headers.get("content-type"),
                    "body": base64.b64decode(payload) if payload is not None else None,
                }
            )
            match destination.path:
                case "/start":
                    self.respond(
                        200,
                        [
                            ("X-Relay-Status", "303"),
                            ("Location", "https://other.example.test/final"),
                        ],
                    )
                case "/repeat":
                    self.respond(
                        200, [("X-Relay-Status", "307"), ("Location", "/repeat")]
                    )
                case "/preserve":
                    self.respond(
                        200, [("X-Relay-Status", "307"), ("Location", "/binary")]
                    )
                case "/binary":
                    self.respond(200, [("X-Relay-Status", "200")], b"\x00\xff")
                case "/final":
                    self.respond(
                        200,
                        [
                            ("X-Relay-Status", "201"),
                            ("Access-Control-Allow-Origin", "*"),
                            ("X-Upstream", "preserved"),
                        ],
                        b'{"result":"from upstream"}',
                    )
                case "/refused":
                    self.respond(
                        403,
                        [("X-Relay-Error", "1")],
                        json.dumps(
                            {"error": f"Blocked by the project policy {credential}"}
                        ).encode(),
                    )
                case "/unavailable":
                    self.respond(503)
                case "/invalid":
                    self.respond(200, [("X-Relay-Status", "700")])
                case "/empty":
                    self.respond(200, [("X-Relay-Status", "204")], b"ignored")
                case _:
                    self.respond(
                        200, [("X-Relay-Status", "429")], b'{"error":"rate limited"}'
                    )

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield (f"http://127.0.0.1:{server.server_port}/relay", credential, requests)
        finally:
            server.shutdown()
            worker.join()


async def test_relay_envelopes_redirects_and_rebound_status(relay, monkeypatch):
    endpoint, credential, requests = relay
    monkeypatch.setenv(RELAY_URL_ENV, endpoint)
    monkeypatch.setenv(RELAY_CREDENTIAL_ENV, credential)
    http = RelayHttp()
    body = {"enabled": True}
    private = secrets.token_urlsafe(16)
    result = await http.post(
        "https://upstream.example.test/start",
        body,
        {"headers": {"Authorization": f"Bearer {private}", "X-API-Key": private}},
    )
    assert result["status"] == 201
    assert result["data"] == {"result": "from upstream"}
    assert result["headers"]["x-upstream"] == "preserved"
    assert "x-relay-status" not in result["headers"]
    assert "access-control-allow-origin" not in result["headers"]
    assert json.loads(requests[0]["body"]) == body
    assert requests[0]["authorization"] and requests[0]["apiKey"]
    assert requests[1] == {
        "target": "/final",
        "method": "GET",
        "authorization": False,
        "apiKey": False,
        "contentType": None,
        "body": None,
    }

    binary = await http.post(
        "https://upstream.example.test/preserve",
        b"sample",
        {"responseType": "arraybuffer"},
    )
    assert binary["data"] == b"\x00\xff"
    assert requests[-1]["method"] == "POST"
    assert requests[-1]["body"] == b"sample"
    assert (await http.get("https://upstream.example.test/empty"))["data"] is None
    assert (await http.get(endpoint, {"responseType": "text"}))["data"] == "direct"


async def test_relay_errors_remain_distinct_from_upstream_http_errors(
    relay, monkeypatch
):
    endpoint, credential, _requests = relay
    monkeypatch.delenv(RELAY_URL_ENV, raising=False)
    monkeypatch.delenv(RELAY_CREDENTIAL_ENV, raising=False)
    with pytest.raises(RelayError) as missing:
        await RelayHttp().get("https://upstream.example.test/empty")
    assert missing.value.code == "RELAY_CONFIG"
    http = RelayHttp(endpoint, credential, max_redirects=1)
    for path, kind in (
        ("invalid", "protocol"),
        ("refused", "refused"),
        ("unavailable", "unavailable"),
        ("repeat", "redirect"),
    ):
        with pytest.raises(RelayError) as failed:
            await http.get(f"https://upstream.example.test/{path}")
        assert failed.value.kind == kind
        assert failed.value.code == f"RELAY_{kind.upper()}"
        assert credential not in str(failed.value)
    with pytest.raises(HttpError, match="HTTP 429") as upstream:
        await http.get("https://upstream.example.test/upstream-limit")
    assert upstream.value.response["data"] == {"error": "rate limited"}
    with pytest.raises(HttpError, match="HTTP 303"):
        await http.get("https://upstream.example.test/start", {"redirect": "manual"})
    with pytest.raises(RelayError, match="answered with a redirect"):
        await http.get("https://upstream.example.test/start", {"redirect": "error"})
