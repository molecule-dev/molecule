"""Verify the outbound HTTP contract against a loopback service."""

import asyncio
import json
import secrets
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.axios_http import AxiosHttp
from molecule_api.bonds.native_http import FetchHttp, NativeHttp
from molecule_api.http_client import (
    Http,
    HttpClient,
    HttpClientFactory,
    HttpClientInterceptors,
    HttpError,
)


@pytest.fixture
def origin():
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def respond(self):
            parts = urlsplit(self.path)
            received = self.rfile.read(
                int(self.headers.get("Content-Length", "0"))
            ).decode()
            status, content_type, payload = 200, "application/json", b""
            match parts.path:
                case "/empty":
                    status = 204
                case "/binary":
                    content_type, payload = "application/octet-stream", b"\x00\xff"
                case "/text":
                    content_type, payload = "text/plain", b"ordinary text"
                case "/charset":
                    content_type = "text/plain; charset=iso-8859-1"
                    payload = "\ufeffcafé".encode()
                case "/invalid-number":
                    payload = b'{"value":NaN}'
                case "/denied" | "/custom-denied":
                    status, payload = 403, b'{"error":"denied"}'
                case _:
                    payload = json.dumps(
                        {
                            "method": self.command,
                            "query": parse_qs(parts.query),
                            "body": received,
                            "contentType": self.headers.get("Content-Type"),
                            "headers": {
                                header: self.headers.get(header)
                                for header in ("X-Base", "X-Request", "X-Intercepted")
                            },
                        }
                    ).encode()
            reason = {
                "/charset": "Fixture Accepted",
                "/custom-denied": "Fixture Denied",
            }.get(parts.path)
            self.send_response(status, reason)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)

        do_GET = respond
        do_POST = respond
        do_PUT = respond
        do_PATCH = respond
        do_DELETE = respond
        do_HEAD = respond

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            worker.join()


async def test_core_client_defaults_and_delegation(origin):
    http = Http(BondRegistry())
    assert not http.has_client()
    assert isinstance(http.get_client(), HttpClient)
    options = {
        "baseURL": origin,
        "params": {"flag": True, "display": "New menu", "unset": None},
    }
    response = await http.get("/items?category=demo", options)
    assert response["request"]["url"].endswith(
        "?category=demo&flag=true&display=New%20menu"
    )
    assert response["data"]["query"] == {
        "category": ["demo"],
        "flag": ["true"],
        "display": ["New menu"],
    }
    assert response["data"]["contentType"] is None
    for operation in (http.post, http.put, http.patch):
        result = await operation(
            f"{origin}/items",
            {"name": "例"},
            {"headers": {"content-type": "application/custom"}},
        )
        assert result["data"]["method"] == operation.__name__.upper()
        assert json.loads(result["data"]["body"]) == {"name": "例"}
        assert result["data"]["contentType"] == "application/custom"
    assert (await http.delete(f"{origin}/items"))["data"]["method"] == "DELETE"
    assert (await http.request(f"{origin}/items", {"method": "HEAD"}))["data"] is None
    assert (await http.get(f"{origin}/empty"))["data"] is None
    assert (await http.get(f"{origin}/text"))["data"] is None
    assert (await http.get(f"{origin}/text", {"responseType": "text"}))[
        "data"
    ] == "ordinary text"

    bond = FetchHttp()
    assert not isinstance(bond, (HttpClientFactory, HttpClientInterceptors))
    http.set_client(bond)
    assert http.has_client() and http.get_client() is bond
    assert (await http.get(f"{origin}/items"))["data"][
        "contentType"
    ] == "application/json"


async def test_core_http_response_and_string_payload_match_typescript(origin):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/core/http/src/client.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript HTTP client are required")
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        r"""
        const { defaultClient } = await import(process.argv[1]);
        const origin = process.argv[2];
        const plain = await defaultClient.post(`${origin}/items`, 'café');
        const text = await defaultClient.get(`${origin}/charset`, { responseType: 'text' });
        const invalid = await defaultClient.get(`${origin}/invalid-number`);
        const binary = await defaultClient.get(`${origin}/binary`, { responseType: 'blob' });
        const escaped = await defaultClient.post(`${origin}/items`, { text: '\ud83d' });
        const denied = await defaultClient.get(`${origin}/custom-denied`).catch(error =>
          [error.message, error.response.statusText, error.response.data]);
        console.log(JSON.stringify({ plain: plain.data, text: text.data,
          reason: text.statusText, invalid: invalid.data, binary: binary.data,
          escaped: escaped.data, denied }));
        """,
        source.as_uri(),
        origin,
        env={"NO_PROXY": "127.0.0.1"},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(process.communicate(), 12)
    assert process.returncode == 0, diagnostic.decode()

    http = Http(BondRegistry())
    plain = await http.post(f"{origin}/items", "café")
    text = await http.get(f"{origin}/charset", {"responseType": "text"})
    invalid = await http.get(f"{origin}/invalid-number")
    binary = await http.get(f"{origin}/binary", {"responseType": "blob"})
    escaped = await http.post(f"{origin}/items", {"text": "\ud83d"})
    with pytest.raises(HttpError) as denied:
        await http.get(f"{origin}/custom-denied")
    assert denied.value.response is not None
    assert {
        "plain": plain["data"],
        "text": text["data"],
        "reason": text["statusText"],
        "invalid": invalid["data"],
        "binary": binary["data"],
        "escaped": escaped["data"],
        "denied": [
            str(denied.value),
            denied.value.response["statusText"],
            denied.value.response["data"],
        ],
    } == json.loads(output)


async def test_fetch_bond_content_negotiation_and_structured_errors(origin):
    client = FetchHttp()
    query = await client.get(
        "/items", {"baseURL": origin, "params": {"sort": "start time"}}
    )
    assert query["request"]["url"].endswith("?sort=start+time")
    for response_type in ("blob", "arraybuffer"):
        assert (await client.get(f"{origin}/binary", {"responseType": response_type}))[
            "data"
        ] == b"\x00\xff"
    assert (await client.post(f"{origin}/items", None))["data"]["body"] == "null"
    assert (await client.get(f"{origin}/empty"))["data"] is None
    with pytest.raises(HttpError, match="Invalid JSON response"):
        await client.get(f"{origin}/text")
    with pytest.raises(HttpError, match="Invalid JSON response"):
        await client.get(f"{origin}/invalid-number")
    text = await client.get(f"{origin}/charset", {"responseType": "text"})
    assert text["statusText"] == "Fixture Accepted"
    assert text["data"] == "café"

    credential = secrets.token_hex(16)
    with pytest.raises(HttpError, match="HTTP 403") as denied:
        await client.post(
            f"{origin}/denied?access_token={credential}",
            {"password": credential},
            {"headers": {"aUtHoRiZaTiOn": credential, "Cookie": credential}},
        )
    assert denied.value.response["data"] == {"error": "denied"}
    assert denied.value.request["body"] == "[REDACTED]"
    assert denied.value.request["headers"]["aUtHoRiZaTiOn"] == "[REDACTED]"
    assert credential not in repr(denied.value.response)


async def test_fetch_requests_match_typescript_on_loopback(origin):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/http/fetch/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original TypeScript fetch bond are required")
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        const { fetchClient } = await import(process.argv[1]);
        const baseURL = process.argv[2];
        const [query, put, empty, binary, text] = await Promise.all([
          fetchClient.get('/items?existing=3', {
            baseURL, params: { count: 7.0, small: 1e-7, q: ' ~*', active: false },
          }),
          fetchClient.put('/items', { name: '例' }, {
            baseURL, headers: { 'content-type': 'application/custom' },
          }),
          fetchClient.get('/empty', { baseURL }),
          fetchClient.get('/binary', { baseURL, responseType: 'blob' }),
          fetchClient.get('/charset', { baseURL, responseType: 'text' }),
        ]);
        const denied = await fetchClient.get('/denied', { baseURL }).catch(error =>
          [error.message, error.response.status, error.response.data]);
        const rejected = await Promise.all([
          fetchClient.request('/items', { baseURL, body: 'fixture' }),
          fetchClient.request('/items', { baseURL, method: 'HEAD', body: 'fixture' }),
          fetchClient.request(baseURL.replace('://', '://fixture:test@') + '/items'),
        ].map(result => result.then(() => false, () => true)));
        console.log(JSON.stringify({
          query: [query.request.url, query.data], put: put.data, empty: empty.data,
          binary: Array.from(new Uint8Array(await binary.data.arrayBuffer())),
          text: [text.statusText, text.data], denied, rejected,
        }));
        """,
        source.as_uri(),
        origin,
        env={"NO_PROXY": "127.0.0.1"},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(process.communicate(), 12)
    assert process.returncode == 0, diagnostic.decode()

    client = FetchHttp()
    query = await client.get(
        "/items?existing=3",
        {
            "baseURL": origin,
            "params": {"count": 7.0, "small": 1e-7, "q": " ~*", "active": False},
        },
    )
    put = await client.put(
        "/items",
        {"name": "例"},
        {"baseURL": origin, "headers": {"content-type": "application/custom"}},
    )
    empty = await client.get("/empty", {"baseURL": origin})
    binary = await client.get("/binary", {"baseURL": origin, "responseType": "blob"})
    text = await client.get("/charset", {"baseURL": origin, "responseType": "text"})
    with pytest.raises(HttpError) as denied:
        await client.get("/denied", {"baseURL": origin})

    rejected = []
    for address, options in (
        ("/items", {"baseURL": origin, "body": "fixture"}),
        ("/items", {"baseURL": origin, "method": "HEAD", "body": "fixture"}),
        (origin.replace("://", "://fixture:test@") + "/items", {}),
    ):
        with pytest.raises(HttpError) as invalid:
            await client.request(address, options)
        assert "fixture" not in repr(invalid.value.request)
        rejected.append(invalid.value.code == "REQUEST_FAILED")

    assert {
        "query": [query["request"]["url"], query["data"]],
        "put": put["data"],
        "empty": empty["data"],
        "binary": list(binary["data"]),
        "text": [text["statusText"], text["data"]],
        "denied": [
            str(denied.value),
            denied.value.response["status"],
            denied.value.response["data"],
        ],
        "rejected": rejected,
    } == json.loads(output)


async def test_http_timeout_and_abort_cancel_pending_io():
    started = asyncio.Event()
    finished = asyncio.Event()

    async def transport(_request):
        started.set()
        try:
            await asyncio.sleep(10)
        finally:
            finished.set()

    client = FetchHttp(transport=httpx.MockTransport(transport))
    with pytest.raises(HttpError) as timeout:
        await client.get("https://example.test/slow", {"timeout": 10})
    assert timeout.value.isTimeout
    assert timeout.value.code == "ETIMEDOUT"
    assert finished.is_set()

    started.clear()
    finished.clear()
    signal = asyncio.Event()
    pending = asyncio.create_task(
        client.get("https://example.test/abort", {"signal": signal})
    )
    await asyncio.wait_for(started.wait(), 1)
    signal.set()
    with pytest.raises(HttpError) as aborted:
        await pending
    assert aborted.value.isAborted and not aborted.value.isTimeout
    assert finished.is_set()
    started.clear()
    with pytest.raises(HttpError, match="Request aborted"):
        await client.get("https://example.test/already-aborted", {"signal": signal})
    assert not started.is_set()


async def test_fetch_uses_the_callers_abort_signal_as_its_deadline():
    async def transport(_request):
        await asyncio.sleep(0.02)
        return httpx.Response(200, json={"completed": True})

    client = FetchHttp(transport=httpx.MockTransport(transport))
    response = await asyncio.wait_for(
        client.get(
            "https://example.test/slow", {"signal": asyncio.Event(), "timeout": 1}
        ),
        timeout=1,
    )
    assert response["data"] == {"completed": True}


async def test_core_timeout_ends_at_headers_while_fetch_bounds_the_response_body():
    class SlowBody(httpx.AsyncByteStream):
        async def __aiter__(self):
            await asyncio.sleep(0.06)
            yield b'{"completed":true}'

    async def transport(_request):
        return httpx.Response(200, stream=SlowBody())

    http = NativeHttp(transport=httpx.MockTransport(transport))
    fetch = FetchHttp(transport=httpx.MockTransport(transport))
    url = "https://example.test/stream"
    assert (await http.get(url, {"timeout": 20}))["data"] == {"completed": True}
    with pytest.raises(HttpError) as timeout:
        await fetch.get(url, {"timeout": 20})
    assert timeout.value.isTimeout


async def test_axios_bond_merges_defaults_and_runs_removable_interceptors(origin):
    assert isinstance(AxiosHttp(), HttpClientFactory)
    assert isinstance(AxiosHttp(), HttpClientInterceptors)
    client = AxiosHttp({"baseURL": origin, "headers": {"X-Base": "default"}})
    sequence = []

    async def request_hook(request):
        sequence.append("request")
        return {**request, "headers": {**request["headers"], "X-Intercepted": "one"}}

    def response_hook(response):
        sequence.append("response")
        return {
            **response,
            "headers": {**response["headers"], "x-response-hook": "two"},
        }

    async def error_hook(error):
        sequence.append("error")
        assert error.code == "ERR_BAD_REQUEST"
        assert error.request["headers"]["authorization"] == "[REDACTED]"
        return error

    stop_request = client.add_request_interceptor(request_hook)
    stop_response = client.add_response_interceptor(response_hook)
    stop_error = client.add_error_interceptor(error_hook)
    emitted = await client.post(
        "items",
        {"name": "new form"},
        {
            "headers": {
                "X-Request": "request",
                "content-type": "application/x-www-form-urlencoded",
            }
        },
    )
    assert emitted["data"]["headers"] == {
        "X-Base": "default",
        "X-Request": "request",
        "X-Intercepted": "one",
    }
    assert emitted["data"]["body"] == "name=new+form"
    assert emitted["headers"]["x-response-hook"] == "two"
    with pytest.raises(HttpError, match="HTTP 403"):
        await client.get(
            "denied", {"headers": {"Authorization": secrets.token_hex(16)}}
        )
    assert sequence == ["request", "response", "request", "error"]
    stop_request()
    stop_request()
    stop_response()
    stop_error()
    assert (await client.get("text"))["data"] == "ordinary text"
    assert sequence == ["request", "response", "request", "error"]

    derived = client.create({"headers": {"X-Base": "custom"}})
    assert (await derived.get("items"))["data"]["headers"]["X-Base"] == "custom"
    assert (await client.get("items"))["data"]["headers"]["X-Base"] == "default"
