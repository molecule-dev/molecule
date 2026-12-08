"""Check readable HTML output and both providers against local HTTP receivers."""

import gzip
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.molecule_web_content import MoleculeWebContent
from molecule_api.bonds.readability_web_content import (
    ReadabilityWebContent,
    extract_readable,
)
from molecule_api.web_content import WebContent, WebContentTooLarge

ARTICLE = """<!doctype html><html><head><title>Deep work in practice</title>
<meta name="description" content="How to actually focus."></head><body>
<nav><a href="/home">Home</a><a href="/home">Duplicate</a></nav>
<article><h1>Deep work in practice</h1>
<p>The first rule is <a href="/rules">simple rules</a>, applied <b>daily</b>.</p>
<h2>Blocks</h2><table><tr><th>Day</th><th>Hours</th></tr><tr><td>Mon</td><td>4</td></tr></table>
<a href="https://example.test/ref">an external ref</a>
<a href="mailto:test@example.test">mail</a></article>
<script>document.title = 'unused fixture'</script></body></html>"""


def test_readability_extraction_metadata_links_markup_and_limits():
    result = extract_readable(
        ARTICLE, base_url="https://blog.example.test/posts/1", include_links=True
    )
    assert result["title"] == "Deep work in practice"
    assert result["description"] == "How to actually focus."
    assert result["bytes"] == len(ARTICLE.encode())
    assert result["links"] == [
        {"url": "https://blog.example.test/home", "text": "Home"},
        {"url": "https://blog.example.test/rules", "text": "simple rules"},
        {"url": "https://example.test/ref", "text": "an external ref"},
    ]
    assert (
        "[simple rules](https://blog.example.test/rules), applied **daily**."
        in result["content"]
    )
    assert "| Day | Hours |" in result["content"]
    assert "unused fixture" not in result["content"]
    assert "Duplicate" not in result["content"]
    plain = extract_readable(ARTICLE, format="text", include_links=True)
    assert plain["format"] == "text"
    assert "The first rule is simple rules, applied daily." in plain["content"]
    assert plain["links"] == [
        {"url": "https://example.test/ref", "text": "an external ref"}
    ]
    assert (
        "enable JS"
        in extract_readable("<html><body><noscript>enable JS</noscript></body></html>")[
            "content"
        ]
    )
    cards = "".join(f'<a href="/part/{index}">{"x" * 300}</a>' for index in range(210))
    capped = extract_readable(
        cards,
        base_url="https://blog.example.test",
        include_links=True,
        max_content_chars=50,
    )
    assert len(capped["links"]) == 200
    assert len(capped["links"][0]["text"]) == 200
    assert capped["truncated"] and len(capped["content"]) == 50


async def test_readability_matches_original_markup_and_loopback(
    run_original_provider, content_receiver
):
    fixture = os.getenv("MOLECULE_TEST_READABILITY_JS_DIR")
    if not fixture:
        pytest.skip("Pinned jsdom, Readability, and Turndown fixtures are required")
    base, _, _requests = content_receiver
    origin = "https://blog.example.test/posts/1"
    code = (
        "<!doctype html><html><head><title>Example | Site</title></head>"
        "<body><main><section><h1>Example</h1><p>First paragraph.</p>"
        "<pre><code>n = 1</code></pre><p>Last paragraph.</p></section></main>"
        "</body></html>"
    )
    cases = [
        [
            {"html": ARTICLE, "baseUrl": origin},
            {"format": "text", "includeLinks": True},
        ],
        [
            {"html": ARTICLE, "baseUrl": origin},
            {"format": "markdown", "includeLinks": True},
        ],
        [{"html": "<html><body><noscript>enable JS</noscript></body></html>"}, {}],
        [{"html": code, "baseUrl": origin}, {"includeLinks": True}],
    ]
    expected = await run_original_provider(
        "bonds/web-content/readability",
        """
        const reader = provider.createProvider({allowPrivateNetworks:true});
        const result = [];
        for (const [source, options] of data.cases) {
          result.push(await reader.extract(source, options));
        }
        result.push(await reader.fetch({url:data.url}, {includeLinks:true}));
        result.push(await reader.fetch({url:data.gzip}, {includeLinks:true}));
        process.stdout.write(JSON.stringify(result));
        """,
        {"url": base + "/original", "gzip": base + "/gzip", "cases": cases},
        fixtures=(fixture,),
    )
    reader = ReadabilityWebContent(allow_private_targets=True)
    try:
        actual = [await reader.extract(source, options) for source, options in cases]
        actual.append(
            await reader.fetch({"url": base + "/original"}, {"includeLinks": True})
        )
        actual.append(
            await reader.fetch({"url": base + "/gzip"}, {"includeLinks": True})
        )
    finally:
        await reader.close()
    assert actual == expected


@pytest.fixture
def content_receiver():
    key = uuid4().hex
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, body, headers):
            self.send_response(status)
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            requests.append((self.path, self.headers.get("Accept-Encoding")))
            if self.path == "/original":
                self.respond(302, b"", {"Location": "/posts/final"})
            elif self.path == "/large":
                self.respond(200, b"x" * 1025, {})
            elif self.path == "/gzip":
                self.respond(
                    200,
                    gzip.compress(ARTICLE.encode()),
                    {
                        "Content-Encoding": "gzip",
                        "Content-Type": "text/html; charset=utf-8",
                    },
                )
            elif self.path == "/large-gzip":
                self.respond(
                    200, gzip.compress(b"x" * 1025), {"Content-Encoding": "gzip"}
                )
            else:
                self.respond(
                    200, ARTICLE.encode(), {"Content-Type": "text/html; charset=utf-8"}
                )

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(
                (self.path, self.headers.get("Authorization") == f"Bearer {key}", data)
            )
            status, headers = 200, {"Content-Type": "application/json"}
            if data.get("url", "").endswith("/limited"):
                status, payload = (
                    429,
                    {"error": key, "errorKey": "broker.error.rateLimited"},
                )
                headers["Retry-After"] = "4"
            elif data.get("url", "").endswith("/empty"):
                payload = {}
            else:
                payload = {
                    "content": "Readable fixture",
                    "format": "text",
                    "truncated": False,
                    "bytes": 13,
                }
            self.respond(status, json.dumps(payload).encode(), headers)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, requests
        finally:
            server.shutdown()
            worker.join(timeout=1)


async def test_readability_local_url_and_app_registry(content_receiver):
    origin, _, requests = content_receiver
    guarded, local = (
        ReadabilityWebContent(),
        ReadabilityWebContent(allow_private_targets=True, max_fetch_bytes=1024),
    )
    contents = WebContent(BondRegistry())
    assert not contents.has_provider()
    with pytest.raises(LookupError):
        contents.get_provider()
    try:
        contents.set_provider(guarded)
        with pytest.raises(ValueError, match="public address"):
            await contents.fetch_content({"url": origin + "/original"})
        assert not requests
        contents.set_provider(local)
        out = await contents.fetch_content(
            {"url": origin + "/original"}, {"includeLinks": True}
        )
        assert out["url"] == origin + "/original"
        assert out["finalUrl"] == origin + "/posts/final"
        assert (
            out["statusCode"] == 200
            and out["contentType"] == "text/html; charset=utf-8"
        )
        assert out["links"][1]["url"] == origin + "/rules"
        assert out["bytes"] == len(ARTICLE.encode())
        with pytest.raises(WebContentTooLarge, match="1024 byte"):
            await contents.fetch_content({"url": origin + "/large"})
        with pytest.raises(WebContentTooLarge, match="1024 byte"):
            await contents.fetch_content({"url": origin + "/large-gzip"})
        with pytest.raises(ValueError, match="browser engine"):
            await contents.fetch_content({"url": origin}, {"mode": "browser"})
        with pytest.raises(ValueError, match="exactly one"):
            await contents.fetch_content({"url": origin, "html": "fixture"})
        with pytest.raises(ValueError, match="absolute http"):
            await contents.extract_content({"html": ARTICLE, "baseUrl": "relative"})
        extracted = await contents.extract_content(
            {"html": ARTICLE, "baseUrl": origin}, {"format": "text"}
        )
        assert extracted["url"] == origin and "finalUrl" not in extracted
        assert requests == [
            ("/original", "gzip, deflate"),
            ("/posts/final", "gzip, deflate"),
            ("/large", "gzip, deflate"),
            ("/large-gzip", "gzip, deflate"),
        ]
    finally:
        await guarded.close()
        await local.close()


async def test_hosted_browser_and_extraction_wire(content_receiver):
    origin, key, requests = content_receiver
    content = MoleculeWebContent(services_url=origin + "/service", api_key=key)
    source = {"url": "https://example.test/content"}
    result = await content.fetch(
        source,
        {"mode": "browser", "format": "text", "includeLinks": True, "settleMs": 250},
    )
    assert result["content"] == "Readable fixture"
    assert (
        await content.extract({"html": "<p>fixture</p>", "baseUrl": source["url"]})
    )["bytes"] == 13
    assert requests == [
        (
            "/service/web-content/fetch",
            True,
            {
                **source,
                "options": {
                    "mode": "browser",
                    "format": "text",
                    "includeLinks": True,
                    "settleMs": 250,
                },
            },
        ),
        (
            "/service/web-content/extract",
            True,
            {"html": "<p>fixture</p>", "baseUrl": source["url"]},
        ),
    ]
    with pytest.raises(MoleculeServiceError) as limited:
        await content.fetch({"url": source["url"] + "/limited"})
    assert (
        limited.value.status,
        limited.value.error_key,
        limited.value.retry_after_seconds,
    ) == (429, "broker.error.rateLimited", 4)
    assert key not in str(limited.value)
    with pytest.raises(MoleculeServiceError) as invalid:
        await content.fetch({"url": source["url"] + "/empty"})
    assert invalid.value.status == 502
    with pytest.raises(MoleculeServiceError, match="settleMs"):
        await content.fetch(source, {"mode": "browser", "settleMs": 5001})
    with pytest.raises(MoleculeServiceError) as too_large:
        await content.extract({"html": "x" * 2_000_001})
    assert too_large.value.status == 413
    assert len(requests) == 4


async def test_credentialed_extract_content():
    if not os.getenv("MOLECULE_API_KEY"):
        pytest.skip("MOLECULE_API_KEY is required for live hosted web content")
    result = await MoleculeWebContent().extract({"html": ARTICLE}, {"format": "text"})
    if "simple rules" not in result["content"]:
        pytest.fail("The hosted content extractor omitted the article text")


async def test_molecule_web_content_matches_original_loopback(
    content_receiver,
    run_original_provider,
):
    fixtures = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixtures:
        pytest.skip("The original provider dependencies are required")
    origin, key, requests = content_receiver
    services = origin + "/service"
    cases = [
        [
            "fetch",
            {"url": " https://example.test/content "},
            {
                "mode": "browser",
                "format": "text",
                "includeLinks": True,
                "settleMs": 250.0,
                "ignored": True,
            },
        ],
        ["fetch", {"url": "https://example.test/raw"}, {"mode": "raw", "settleMs": 0}],
        [
            "extract",
            {"html": "<p>Local fixture</p>", "baseUrl": "https://example.test/"},
            {"format": "markdown", "includeLinks": False},
        ],
        ["extract", {"html": "<p>Local fixture</p>"}],
        ["extract", {"html": "<p>Local fixture</p>", "baseUrl": ""}],
        ["fetch", {"url": "https://example.test/limited"}],
        ["fetch", {"url": "https://example.test/empty"}],
        ["fetch", {"url": "https://example.test", "html": "Conflicting inputs"}],
        ["fetch", {"url": "https://example.test"}, {"settleMs": 5001}],
        ["extract", {"html": ""}],
        ["extract", {"html": "<p>Local fixture</p>"}, {"format": "rtf"}],
    ]
    reference = await run_original_provider(
        "bonds/web-content/molecule",
        """
        const subject = new provider.MoleculeWebContentProvider({
          servicesUrl: data.services, apiKey: data.key,
        });
        const results = [];
        for (const [method, ...args] of data.cases) {
          try { results.push(await subject[method](...args)); }
          catch (error) { results.push([error.status, error.errorKey]); }
        }
        process.stdout.write(JSON.stringify(results));
        """,
        {"services": services, "key": key, "cases": cases},
        fixtures=(fixtures,),
    )
    original_requests = requests.copy()
    requests.clear()
    provider = MoleculeWebContent(api_key=key, services_url=services)
    actual = []
    for method, *args in cases:
        try:
            actual.append(await getattr(provider, method)(*args))
        except MoleculeServiceError as error:
            actual.append([error.status, error.error_key])
    assert actual == reference
    assert requests == original_requests
