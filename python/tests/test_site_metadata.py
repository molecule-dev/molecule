"""Metadata discovery, response limits, and public URL validation."""

import asyncio
import gzip
import json
import os
import re
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from molecule_api.link_preview import (
    LinkPreviewError,
    fetch_html,
    get_link_preview,
    host_resolves_to_private,
    is_host_blocked,
    is_ip_literal,
    is_private_host,
    parse_html,
)
from molecule_api.oembed import (
    OEmbedError,
    OEmbedProvider,
    build_provider_endpoint,
    discover_oembed_url,
    fetch_text,
    find_provider,
    oembed,
    sanitize_html,
)

_PAGE = """<!doctype html><html><head>
<meta property="og:title" content="First &amp; second">
<meta property="og:title" content="Ignored second title">
<meta content="A card&nbsp;summary" name="twitter:description">
<meta property="og:image" content="/art/icon.png?a=1&amp;b=2">
<meta property="og:type" content="article">
<link href="/embed?token=fixture" type="application/json+oembed" rel="alternate">
<title>Different title</title></head><body><p>Page content</p></body></html>"""
_EMBED = {
    "type": "rich",
    "version": 1,
    "html": '<blockquote onclick="play()">Clip</blockquote><script>track()</script>',
    "width": "640",
    "thumbnail_height": "150",
    "provider_name": "Media fixture",
    "extra": {"trackingAvailable": False},
}


@pytest.fixture
def metadata_server():
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            path = urlsplit(self.path).path
            requests.append(
                (self.path, self.headers.get("User-Agent"), self.headers.get("Accept"))
            )
            if path in {"/start", "/loop"}:
                self.send_response(302)
                self.send_header("Location", "/page" if path == "/start" else "/loop")
                self.end_headers()
                return
            if path in {"/embed", "/provider"}:
                body = json.dumps(_EMBED).encode()
                content_type = "application/json; charset=utf-8"
            elif path == "/invalid-json-number":
                body = b'{"type":"rich","width":NaN}'
                content_type = "application/json"
            elif path == "/wrong" or path == "/malformed-json":
                body = b"not a document"
                content_type = "image/png" if path == "/wrong" else "application/json"
            elif path == "/none":
                body = b"<html><head><title>Plain example</title></head></html>"
                content_type = "text/html"
            else:
                body = _PAGE.encode() + b" " * 10_000
                content_type = "text/html; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            if path == "/page":
                body = gzip.compress(body)
                self.send_header("Content-Encoding", "gzip")
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


class _Cache:
    def __init__(self):
        self.entries = {}
        self.writes = []

    def get(self, key):
        return self.entries.get(key)

    async def set(self, key, value, ttl_ms):
        self.entries[key] = value
        self.writes.append((key, ttl_ms))


@pytest.mark.asyncio
async def test_link_preview_redirect_headers_cache_and_streamed_compression(
    metadata_server,
):
    origin, requests = metadata_server
    cache = _Cache()
    options = {
        "allowPrivateNetworks": True,
        "cache": cache,
        "cacheTtlMs": 21_000,
        "maxBodyBytes": 512,
    }
    result = await get_link_preview(origin + "/start", options)
    assert result == {
        "url": origin + "/page",
        "title": "First & second",
        "description": "A card summary",
        "image": origin + "/art/icon.png?a=1&b=2",
        "oembedUrl": origin + "/embed?token=fixture",
        "siteName": "127.0.0.1",
        "type": "article",
    }
    assert (await get_link_preview(origin + "/start", options)) == result
    assert cache.writes == [(origin + "/start", 21_000)]
    assert [(path, agent) for path, agent, _ in requests] == [
        ("/start", "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)"),
        ("/page", "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)"),
    ]
    response = await fetch_html(
        origin + "/page", {"allowPrivateNetworks": True, "maxBodyBytes": 62}
    )
    assert response["body"] == _PAGE[:62]


async def test_oembed_raw_fetch_allows_an_explicit_accept_and_optional_type_filter():
    requests = []

    async def fetch(url, headers):
        requests.append((url, headers["accept"]))
        return httpx.Response(200, content=b"fixture text")

    url = "http://127.0.0.1/metadata"
    options = {"allowPrivateNetworks": True, "fetch": fetch, "accept": "text/plain"}
    response = await fetch_text(url, {**options, "maxBodyBytes": 8})
    assert response == {"body": "fixture ", "finalUrl": url, "contentType": ""}
    with pytest.raises(OEmbedError) as rejected:
        await fetch_text(url, {**options, "acceptedContentTypes": ["text/plain"]})
    assert rejected.value.code == "unsupported-content-type"
    assert requests == [(url, "text/plain"), (url, "text/plain")]


async def test_public_metadata_host_guards_match_original_typescript():
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/utilities"
    preview_source = source / "link-preview/src/ssrf.ts"
    oembed_source = source / "oembed/src/ssrf.ts"
    if node is None or not preview_source.is_file() or not oembed_source.is_file():
        pytest.skip("Node and the original public metadata address guards are required")

    hosts = [
        "",
        "localhost",
        "assets.local",
        "preview.internal",
        "preview.intranet",
        "broadcasthost",
        "preview.example.test",
        "10.0.0.1",
        "172.31.255.255",
        "100.100.100.100",
        "127.0.0.1",
        "8.8.8.8",
        "[::1]",
        "[::ffff:7f00:1]",
        "[fd00::1]",
        "[2606:4700:4700::1111]",
    ]
    addresses = [
        [],
        [{"address": "8.8.8.8", "family": 4}],
        [
            {"address": "2606:4700:4700::1111", "family": 6},
            {"address": "::1", "family": 6},
        ],
    ]
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { readFileSync } from 'node:fs';
        const { hosts, addresses } = JSON.parse(readFileSync(0, 'utf8'));
        const checks = await Promise.all(process.argv.slice(1).map(async source => {
          const helpers = await import(source);
          const verdicts = await Promise.all(addresses.map(records =>
            helpers.hostResolvesToPrivate('preview.example.test', async () => records)));
          const hostChecks = await Promise.all(hosts.map(host =>
            helpers.isHostBlocked(host, async () => addresses[1])));
          return {
            literal: hosts.map(host => helpers.isIpLiteral(host)),
            private: hosts.map(host => helpers.isPrivateHost(host)),
            verdicts, hostChecks,
          };
        }));
        console.log(JSON.stringify(checks));
        """,
        preview_source.as_uri(),
        oembed_source.as_uri(),
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(
        process.communicate(
            json.dumps({"hosts": hosts, "addresses": addresses}).encode()
        ),
        10,
    )
    assert process.returncode == 0, diagnostic.decode()

    async def public_records(_hostname):
        return addresses[1]

    verdicts = []
    for records in addresses:

        async def lookup(_hostname, result=records):
            return result

        verdicts.append(await host_resolves_to_private("preview.example.test", lookup))
    outcome = {
        "literal": [is_ip_literal(host) for host in hosts],
        "private": [is_private_host(host) for host in hosts],
        "verdicts": verdicts,
        "hostChecks": [await is_host_blocked(host, public_records) for host in hosts],
    }
    assert [outcome, outcome] == json.loads(output)
    assert is_private_host("api.internal.")
    assert is_private_host("LOCALHOST.")
    assert await is_host_blocked("preview.example.test", _failed_lookup)


async def _failed_lookup(_hostname):
    raise OSError("fixture DNS lookup failed")


@pytest.mark.asyncio
async def test_fetch_error_codes_refuse_unapproved_destination_and_surface_contract(
    metadata_server,
):
    origin, requests = metadata_server
    with pytest.raises(LinkPreviewError) as blocked:
        await get_link_preview(origin + "/page")
    assert blocked.value.code == "private-network-blocked" and requests == []
    for path, code in (
        ("/wrong", "unsupported-content-type"),
        ("/loop", "too-many-redirects"),
    ):
        with pytest.raises(LinkPreviewError) as error:
            await get_link_preview(
                origin + path, {"allowPrivateNetworks": True, "maxRedirects": 1}
            )
        assert error.value.code == code

    async def slow(_url, _headers):
        await asyncio.sleep(1)
        return httpx.Response(200)

    with pytest.raises(LinkPreviewError) as timeout:
        await get_link_preview(
            origin + "/page",
            {"allowPrivateNetworks": True, "timeoutMs": 5, "fetch": slow},
        )
    assert timeout.value.code == "timeout"
    with pytest.raises(LinkPreviewError) as protocol:
        await get_link_preview("file:///public.txt")
    assert protocol.value.code == "unsupported-protocol"


@pytest.mark.asyncio
async def test_oembed_discovery_and_custom_provider_use_the_same_http_contract(
    metadata_server,
):
    origin, requests = metadata_server
    options = {"allowPrivateNetworks": True, "maxWidth": 720, "maxHeight": 480}
    discovered = await oembed(origin + "/start", options)
    assert discovered == {
        **_EMBED,
        "html": "<blockquote>Clip</blockquote>",
        "version": "1.0",
        "width": 640,
        "thumbnail_height": 150,
    }
    request, agent, accept = requests[-1]
    assert urlsplit(request).path == "/embed"
    assert parse_qs(urlsplit(request).query) == {
        "token": ["fixture"],
        "maxwidth": ["720"],
        "maxheight": ["480"],
    }
    assert agent == "Mozilla/5.0 (compatible; oEmbedBot/1.0)" and accept.startswith(
        "application/json"
    )

    override = OEmbedProvider(
        "Local receiver", re.compile(r"youtu\.be/"), origin + "/provider?format=json"
    )
    target = "https://youtu.be/example"
    assert find_provider(target, [override]) == override
    assert find_provider(target).name == "YouTube"
    assert await oembed(target, {**options, "providers": [override]}) == discovered
    expected = urlsplit(build_provider_endpoint(override, target, 720, 480))
    assert requests[-1][0] == expected.path + "?" + expected.query
    assert parse_qs(urlsplit(requests[-1][0]).query)["url"] == [target]

    with pytest.raises(OEmbedError) as missing:
        await oembed(origin + "/none", options)
    assert missing.value.code == "no-oembed-endpoint"
    for path in ("/malformed-json", "/invalid-json-number"):
        invalid = OEmbedProvider(
            "Bad response", re.compile(r"youtu\.be/"), origin + path
        )
        with pytest.raises(
            OEmbedError, match="oEmbed payload is not valid JSON"
        ) as invalid_payload:
            await oembed(target, {**options, "providers": [invalid]})
        assert invalid_payload.value.code == "invalid-oembed-payload"


def test_published_metadata_contract_matches_python():
    root = os.getenv("MOLECULE_TEST_METADATA_JS_DIR")
    node = shutil.which("node")
    if not root or not node:
        pytest.skip(
            "The published link preview and oEmbed packages are needed for comparison"
        )
    program = """
import {getLinkPreview} from '@molecule/api-link-preview';
import {findProvider, buildProviderEndpoint, oembed} from '@molecule/api-oembed';
const html = process.argv[1], payload = JSON.parse(process.argv[2]), page = 'http://127.0.0.1:18000/page';
const fetch = async (url) => new Response(new URL(url).pathname === '/embed' ? JSON.stringify(payload) : html,
    {headers: {'content-type': new URL(url).pathname === '/embed' ? 'application/json' : 'text/html'}});
const options = {fetch, allowPrivateNetworks: true};
const target = 'https://youtu.be/example?key=~*+é';
console.log(JSON.stringify({preview: await getLinkPreview(page, options), rich: await oembed(page, options),
    endpoint: buildProviderEndpoint(findProvider(target), target, 640.5, 480.0)}));
"""
    result = subprocess.run(
        [node, "--input-type=module", "-e", program, _PAGE, json.dumps(_EMBED)],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    actual = json.loads(result.stdout)
    page = "http://127.0.0.1:18000/page"
    assert parse_html(_PAGE, page) == actual["preview"]
    assert discover_oembed_url(_PAGE, page) == actual["preview"]["oembedUrl"]
    assert sanitize_html(_EMBED["html"]) == actual["rich"]["html"]
    target = "https://youtu.be/example?key=~*+é"
    assert (
        build_provider_endpoint(find_provider(target), target, 640.5, 480.0)
        == actual["endpoint"]
    )


@pytest.mark.asyncio
async def test_live_public_metadata():
    if not os.getenv("MOLECULE_TEST_LIVE_SITE_METADATA"):
        pytest.skip("Opt in to testing public web pages and oEmbed endpoints")
    async with httpx.AsyncClient(follow_redirects=False, timeout=15) as client:

        async def fetch(url, headers):
            return await client.get(url, headers=headers)

        preview, vimeo, spotify = await asyncio.gather(
            get_link_preview(
                "https://www.iana.org/domains/reserved",
                {"fetch": fetch, "timeoutMs": 15_000},
            ),
            oembed("https://vimeo.com/76979871", {"fetch": fetch, "timeoutMs": 15_000}),
            oembed(
                "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
                {"fetch": fetch, "timeoutMs": 15_000},
            ),
        )
    assert preview["title"] and preview["siteName"] == "www.iana.org"
    assert vimeo["type"] == "video" and "vimeo" in vimeo["provider_name"].lower()
    assert spotify["type"] == "rich" and "spotify" in spotify["provider_name"].lower()
