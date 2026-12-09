"""Verify the egress relay wire contract with a local authenticated stub."""

import asyncio
import base64
import json
import secrets
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.bonds.relay_http import (
    RELAY_CREDENTIAL_ENV,
    RELAY_URL_ENV,
    RelayError,
    RelayHttp,
)
from molecule_api.http_client import Http, HttpError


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
                case "/query":
                    self.respond(200, [("X-Relay-Status", "206")], json.dumps({
                        "query": destination.query, "value": "fixture",
                    }).encode())
                case "/nonstandard":
                    self.respond(200, [("X-Relay-Status", "299")], b'{"result":"nonstandard"}')
                case "/nonjson":
                    self.respond(200, [("X-Relay-Status", "200")], b'{"value":NaN}')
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


async def test_original_relay_and_native_transport_share_live_wire(relay):
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/bonds/http/relay/src/provider.ts"
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript relay provider are required")
    endpoint, credential, requests = relay
    upstream = "https://upstream.example.test"
    script = """
      import {registerHooks} from 'node:module';
      import {readFileSync} from 'node:fs';
      registerHooks({resolve(name, context, next) {
        return next(name.startsWith('./') && name.endsWith('.js') ? name.slice(0, -3) + '.ts' : name, context);
      }});
      const {createRelayClient} = await import(process.argv[1]);
      const {endpoint, credential, upstream} = JSON.parse(readFileSync(0, 'utf8'));
      const client = createRelayClient({relayUrl: endpoint, credential, maxRedirects: 1});
      const results = [];
      for (const [path, options] of [
        ['/query', {method: 'GET', params: {search: 'café ?', limit: 2, nil: null}}],
        ['/start', {method: 'POST', body: {note: 'synthetic'}, headers: {'X-Fixture': 'local'}}],
        ['/preserve', {method: 'POST', body: new Uint8Array([1, 3, 5]), responseType: 'arraybuffer'}],
        ['/nonstandard', {}], ['/nonjson', {}], ['/empty', {}],
        ['/repeat', {}], ['/invalid', {}], ['/refused', {}], ['/unavailable', {}],
      ]) {
        try {
          const result = await client.request(upstream + path, options);
          results.push({status: result.status, statusText: result.statusText,
            data: result.data instanceof ArrayBuffer ? [...new Uint8Array(result.data)] : result.data,
            relayHeader: Object.hasOwn(result.headers, 'x-relay-status')});
        } catch(error) {
          results.push({kind: error.kind, status: error.status ?? null});
        }
      }
      process.stdout.write(JSON.stringify(results));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, source.as_uri(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env={},
    )
    private_input = json.dumps({"endpoint": endpoint, "credential": credential, "upstream": upstream}).encode()
    output, _ = await asyncio.wait_for(child.communicate(private_input), 15)
    assert child.returncode == 0
    original_requests = requests.copy()
    requests.clear()
    native = RelayHttp(endpoint, credential, max_redirects=1)
    results = []
    for path, options in (
        ("/query", {"method": "GET", "params": {"search": "café ?", "limit": 2, "nil": None}}),
        ("/start", {"method": "POST", "body": {"note": "synthetic"}, "headers": {"X-Fixture": "local"}}),
        ("/preserve", {"method": "POST", "body": bytes([1, 3, 5]), "responseType": "arraybuffer"}),
        ("/nonstandard", {}), ("/nonjson", {}), ("/empty", {}),
        ("/repeat", {}), ("/invalid", {}), ("/refused", {}), ("/unavailable", {}),
    ):
        try:
            result = await native.request(upstream + path, options)
        except RelayError as error:
            assert credential not in str(error)
            results.append({"kind": error.kind, "status": error.status})
        else:
            body = result["data"]
            results.append({
                "status": result["status"], "statusText": result["statusText"],
                "data": list(body) if isinstance(body, bytes) else body,
                "relayHeader": "x-relay-status" in result["headers"],
            })
    assert requests == original_requests
    assert results == json.loads(output)


async def test_relay_installation_validates_and_restores_app_http_client(relay, monkeypatch):
    endpoint, credential, _requests = relay
    app, independent = Http(BondRegistry()), Http(BondRegistry())
    original = app.get_client()
    monkeypatch.delenv(RELAY_URL_ENV, raising=False)
    with pytest.raises(RelayError, match="No egress relay URL"):
        RelayHttp().install(app.bonds)
    assert app.get_client() is original and not app.has_client()
    installed = RelayHttp(endpoint, credential)
    undo = installed.install(app.bonds)
    assert app.get_client() is installed and independent.get_client() is original
    assert (await app.get("https://upstream.example.test/empty"))["status"] == 204
    replacement = RelayHttp(endpoint, credential)
    restore = replacement.install(app.bonds)
    restore()
    assert app.get_client() is installed
    undo()
    undo()
    assert app.get_client() is original and not app.has_client()
    changed = installed.install(app.bonds)
    app.set_client(replacement)
    changed()
    assert app.get_client() is replacement
