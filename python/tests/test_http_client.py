"""Verify the outbound HTTP contract against a loopback service."""

import asyncio
import json
import os
import secrets
import shutil
from email import policy
from email.parser import BytesParser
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
                case "/redirect":
                    status = 307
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
            if parts.path == "/redirect":
                self.send_header("Location", "/items")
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


@pytest.mark.parametrize(
    "factory, package, export, error_status",
    [
        (NativeHttp, "core/http/src/client.ts", "defaultClient", None),
        (FetchHttp, "bonds/http/fetch/src/provider.ts", "provider", None),
        (AxiosHttp, "bonds/http/axios/src/client.ts", "client", 307),
    ],
)
async def test_http_redirect_modes_match_typescript(
    origin, factory, package, export, error_status
):
    client = factory()
    observed = []
    for redirect in ("follow", "manual", "error"):
        try:
            reply = await client.get(f"{origin}/redirect", {"redirect": redirect})
        except HttpError as exc:
            observed.append(["error", (exc.response or {}).get("status")])
        else:
            observed.append(["response", reply["status"]])
    assert observed == [["response", 200], ["error", 307], ["error", error_status]]

    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api" / package
    if node is None or not source.is_file():
        return
    args = [source.as_uri(), export, origin]
    if factory is AxiosHttp:
        fixture = Path(os.getenv("MOLECULE_TEST_AXIOS_JS_DIR", str(source.parents[1])))
        if not fixture.joinpath("node_modules/axios/package.json").is_file():
            return
        args.append(fixture.resolve().joinpath("package.json").as_uri())
    script = r"""
        import { registerHooks } from 'node:module';
        const [source, name, origin, axiosFixture] = process.argv.slice(1);
        if (axiosFixture) registerHooks({resolve(name, context, next) {
          if (name === 'axios') return next(name, {...context, parentURL: axiosFixture});
          if (name.startsWith('./') && name.endsWith('.js') && !context.parentURL.includes('node_modules')) {
            return next(name.slice(0, -3) + '.ts', context);
          }
          return next(name, context);
        }});
        const client = (await import(source))[name];
        const outcomes = [];
        for (const redirect of ['follow', 'manual', 'error']) {
          try {
            const response = await client.get(`${origin}/redirect`, { redirect });
            outcomes.push(['response', response.status]);
          } catch (error) {
            outcomes.push(['error', error.response?.status ?? null]);
          }
        }
        process.stdout.write(JSON.stringify(outcomes));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, *args,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env={"NO_PROXY": "127.0.0.1"},
    )
    stdout, _ = await asyncio.wait_for(child.communicate(), 15)
    assert child.returncode == 0, "The original HTTP transport did not complete"
    assert json.loads(stdout) == observed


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
        assert error.request["headers"]["Authorization"] == "[REDACTED]"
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
    with pytest.raises(HttpError, match="status code 403"):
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


async def test_axios_transport_matches_original_client_on_live_local_http(origin):
    node = shutil.which("node")
    root = Path(__file__).resolve().parents[2]
    source = root / "packages/api/bonds/http/axios/src/client.ts"
    oracle = Path(os.getenv("MOLECULE_TEST_AXIOS_JS_DIR", str(source.parents[1])))
    package_file = oracle.joinpath("node_modules/axios/package.json")
    if node is None or not source.is_file() or not package_file.is_file():
        pytest.skip("Node, the original Axios bond, and its pinned dependency are required")
    installed = json.loads(package_file.read_text())
    manifest = json.loads(source.parents[1].joinpath("package.json").read_text())
    assert installed["version"] == manifest["dependencies"]["axios"]
    options = {"baseURL": origin, "headers": {"X-Base": "fixture"}, "timeout": 1_000}
    params = {"query": "café a,b:$~", "limit": 2, "flag": True, "omit": None}
    body = {"space": "two words ~", "tags": ["first", "β"], "nested": {"enabled": True}}
    # No process environment or real credential is passed to the reference client.
    credential = secrets.token_hex(16)
    script = """
      import { registerHooks } from 'node:module';
      import { readFileSync } from 'node:fs';
      registerHooks({resolve(name, context, next) {
        if (name === 'axios') return next(name, {...context, parentURL: process.argv[2]});
        if (name.startsWith('./') && name.endsWith('.js') && !context.parentURL.includes('node_modules')) {
          return next(name.slice(0, -3) + '.ts', context);
        }
        return next(name, context);
      }});
      const {createClient} = await import(process.argv[1]);
      const {options, params, body, credential} = JSON.parse(readFileSync(0, 'utf8'));
      const c = createClient(options);
      const stages = [];
      const detach = c.addRequestInterceptor(options => {
        stages.push(Object.hasOwn(options, 'baseURL'));
        return {...options, headers: {...options.headers, 'X-Intercepted': 'hook'}};
      });
      const form = await c.post('/items', body, {params, headers: {'Content-Type': 'application/x-www-form-urlencoded'}});
      const quoted = await c.post('/items', 'plain message', {headers: {'Content-Type': 'application/json'}});
      const empty = await c.get('/empty');
      const invalid = await c.get('/invalid-number');
      const charset = await c.get('/charset', {responseType: 'text'});
      const binary = await c.get('/binary', {responseType: 'arraybuffer'});
      const denied = await c.post('/denied', {synthetic: true}, {headers: {Authorization: credential}})
        .then(() => ({}), error => ({code: error.code, message: error.message, status: error.response?.status,
          redacted: error.request?.headers?.Authorization === '[REDACTED]' && error.request?.body === '[REDACTED]'}));
      detach();
      const next = await c.create({headers: {'X-Base': 'child'}}).get('/items');
      process.stdout.write(JSON.stringify({form: form.data, quoted: quoted.data, empty: empty.data,
        invalid: invalid.data, charset: [charset.data, charset.statusText], binary: [...binary.data],
        denied, next: next.data, stages, requestKeys: Object.keys(form.request).sort()}));
    """
    child = await asyncio.create_subprocess_exec(
        node, "--input-type=module", "-e", script, source.as_uri(),
        oracle.joinpath("package.json").as_uri(),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env={},
    )
    wire = json.dumps({"options": options, "params": params, "body": body, "credential": credential}).encode()
    result, _ = await asyncio.wait_for(child.communicate(wire), 15)
    assert child.returncode == 0
    expected = json.loads(result)
    client = AxiosHttp(options)
    stages = []

    def hook(options):
        stages.append("baseURL" in options)
        return {**options, "headers": {**options.get("headers", {}), "X-Intercepted": "hook"}}

    remove = client.add_request_interceptor(hook)
    form = await client.post("/items", body, {
        "params": params, "headers": {"Content-Type": "application/x-www-form-urlencoded"},
    })
    quoted = await client.post("/items", "plain message", {"headers": {"Content-Type": "application/json"}})
    empty = await client.get("/empty")
    invalid = await client.get("/invalid-number")
    charset = await client.get("/charset", {"responseType": "text"})
    binary = await client.get("/binary", {"responseType": "arraybuffer"})
    with pytest.raises(HttpError) as denied:
        await client.post("/denied", {"synthetic": True}, {"headers": {"Authorization": credential}})
    error = denied.value
    remove()
    child_result = await client.create({"headers": {"X-Base": "child"}}).get("/items")
    assert {
        "form": form["data"], "quoted": quoted["data"], "empty": empty["data"],
        "invalid": invalid["data"], "charset": [charset["data"], charset["statusText"]],
        "binary": list(binary["data"]),
        "denied": {
            "code": error.code, "message": str(error), "status": error.response["status"],
            "redacted": error.request["headers"]["Authorization"] == "[REDACTED]"
            and error.request["body"] == "[REDACTED]",
        },
        "next": child_result["data"], "stages": stages,
        "requestKeys": sorted(form["request"]),
    } == expected


async def test_axios_multipart_fields_are_streamable_by_a_regular_http_receiver(origin):
    client = AxiosHttp({"baseURL": origin})
    result = await client.post("items", {"label": "café", "tags": ["a", "b"]}, {
        "headers": {"Content-Type": "multipart/form-data"},
    })
    data = result["data"]
    envelope = f"Content-Type: {data['contentType']}\r\n\r\n{data['body']}".encode()
    multipart = BytesParser(policy=policy.default).parsebytes(envelope)
    assert multipart.is_multipart()
    assert [
        (part.get_param("name", header="content-disposition"), part.get_payload(decode=True))
        for part in multipart.iter_parts()
    ] == [("label", "café".encode()), ("tags[]", b"a"), ("tags[]", b"b")]


async def test_axios_explicit_client_and_combined_deadline_and_cancellation():
    completed = []

    async def reply(request):
        if request.url.path == "/slow":
            await asyncio.sleep(0.1)
        completed.append(request)
        return httpx.Response(200, json={"ok": True})

    async with httpx.AsyncClient(
        base_url="https://transport.example.test",
        headers={"X-Base": "injected"},
        transport=httpx.MockTransport(reply),
    ) as underlying:
        client = AxiosHttp({"headers": {"X-Base": "ignored"}}, instance=underlying)
        response = await client.get("/ok")
        assert response["request"] == {"url": "/ok", "method": "GET"}
        assert completed[-1].headers["x-base"] == "injected"
        assert (await client.create({"timeout": 1}).get("/ok"))["data"] == {"ok": True}
        signal = asyncio.Event()
        with pytest.raises(HttpError, match="timeout of 5ms exceeded") as timed_out:
            await client.get("/slow", {"timeout": 5, "signal": signal})
        assert timed_out.value.isTimeout and timed_out.value.code == "ECONNABORTED"
        signal.set()
        with pytest.raises(HttpError, match="canceled") as canceled:
            await client.get("/slow", {"timeout": 1_000, "signal": signal})
        assert canceled.value.isAborted and canceled.value.code == "ERR_CANCELED"
