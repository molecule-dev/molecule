"""Verify web search protocol and credential handling with local receivers."""

import asyncio
import json
import os
import shutil
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.bonds.brave_web_search import BraveWebSearch, BraveWebSearchError
from molecule_api.bonds.molecule_service import MoleculeServiceError
from molecule_api.bonds.molecule_web_search import MoleculeWebSearch
from molecule_api.web_search import WebSearch


@pytest.fixture
def search_fixture():
    key = uuid4().hex
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def respond(self, status, payload, **headers):
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            for name, value in headers.items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode())

        def do_GET(self):
            url = urlsplit(self.path)
            params = parse_qs(url.query)
            calls.append(
                (url.path, self.headers.get("X-Subscription-Token") == key, params)
            )
            if params.get("q") == ["malformed-json"]:
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"not JSON")
            elif params.get("q") == ["redirect"]:
                self.respond(307, {}, Location="/escaped")
            elif params.get("q") == ["limited"]:
                self.respond(429, {"error": key}, **{"Retry-After": "2"})
            else:
                self.respond(
                    200,
                    {
                        "query": {"original": "Tartu & Tallinn"},
                        "web": {
                            "results": [
                                {
                                    "title": "First",
                                    "url": "https://example.test/one",
                                    "description": "First match",
                                },
                                {
                                    "title": "Second",
                                    "url": "https://example.test/two",
                                    "description": "",
                                },
                                {},
                            ]
                        },
                    },
                )

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(
                (self.path, self.headers.get("Authorization") == f"Bearer {key}", data)
            )
            if data["query"] == "limited":
                self.respond(
                    429,
                    {"errorKey": "broker.error.rateLimited", "error": key},
                    **{"Retry-After": "3"},
                )
            elif not data["query"].strip():
                self.respond(400, {"errorKey": "hostedServices.error.invalidInput"})
            elif data["query"] == "malformed":
                self.respond(200, {"query": "malformed"})
            else:
                self.respond(
                    200,
                    {
                        "query": data["query"],
                        "results": [
                            {
                                "title": "Hosted result",
                                "url": "https://example.test/hosted",
                            },
                        ],
                    },
                )

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            thread.join(timeout=1)


async def test_brave_search_defaults_and_provider_registry(search_fixture):
    endpoint, key, calls = search_fixture
    search = WebSearch(BondRegistry())
    separate = WebSearch(BondRegistry())
    with pytest.raises(LookupError):
        await search.search("Tartu")
    provider = BraveWebSearch(
        base_url=endpoint,
        api_key=key,
        defaults={"country": "ee", "searchLang": "et", "count": 3},
    )
    search.set_provider(provider)
    assert search.has_provider() and not separate.has_provider()
    assert search.get_provider().name == "brave"
    result = await search.search("Tartu & Tallinn ☀", {"count": 99})
    assert calls[-1] == (
        "/res/v1/web/search",
        True,
        {
            "q": ["Tartu & Tallinn ☀"],
            "count": ["20"],
            "country": ["ee"],
            "search_lang": ["et"],
        },
    )
    assert result["query"] == "Tartu & Tallinn"
    assert result["results"] == [
        {
            "title": "First",
            "url": "https://example.test/one",
            "description": "First match",
        },
        {"title": "Second", "url": "https://example.test/two"},
        {"title": "", "url": ""},
    ]
    await search.search("Tartu", {"country": "fi", "searchLang": "fi", "count": 0})
    assert calls[-1][2] == {
        "q": ["Tartu"],
        "count": ["1"],
        "country": ["fi"],
        "search_lang": ["fi"],
    }
    await search.search("Tallinn")
    assert calls[-1][2]["count"] == ["3"]
    with pytest.raises(BraveWebSearchError) as limited:
        await search.search("limited")
    assert (limited.value.status, limited.value.retry_after_seconds) == (429, 2)
    assert key not in str(limited.value)
    with pytest.raises(BraveWebSearchError) as redirect:
        await search.search("redirect")
    assert redirect.value.status == 307
    with pytest.raises(BraveWebSearchError, match="400"):
        await search.search("🌱" * 201)
    with pytest.raises(BraveWebSearchError, match="BRAVE_SEARCH_API_KEY"):
        await BraveWebSearch(base_url=endpoint, api_key="").search("Tartu")
    assert [path for path, _, _ in calls] == ["/res/v1/web/search"] * 5
    with pytest.raises(ValueError, match="HTTPS"):
        BraveWebSearch(base_url="http://example.test", api_key=key)


async def test_brave_search_request_and_results_match_original_typescript(
    search_fixture,
):
    node = shutil.which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/web-search/brave/src/provider.ts"
    )
    if node is None or not source.is_file():
        pytest.skip("Node and the original Brave web search provider are required")
    endpoint, fixture_key, calls = search_fixture
    config = {
        "baseUrl": endpoint,
        "apiKey": fixture_key,
        "country": "ee",
        "searchLang": "et",
        "count": 3,
    }
    reference = await asyncio.to_thread(
        subprocess.run,
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        const { createProvider } = await import(process.argv[1]);
        const config = JSON.parse(readFileSync(0, 'utf8'));
        const search = createProvider(config);
        const result = await search.search('Tartu & Tallinn ☀', { count: 30, searchLang: 'en' });
        const errors = [];
        for (const q of ['malformed-json', '🌱'.repeat(201), ' ']) {
          try { await search.search(q); }
          catch (error) { errors.push([error.status, error.message]); }
        }
        console.log(JSON.stringify({ result, errors }));
        """,
            source.as_uri(),
        ],
        input=json.dumps(config),
        env={"NO_PROXY": "127.0.0.1"},
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    expected = json.loads(reference.stdout)
    wire = calls.copy()
    calls.clear()
    provider = BraveWebSearch(
        base_url=endpoint,
        api_key=fixture_key,
        defaults={"country": "ee", "searchLang": "et", "count": 3},
    )
    result = await provider.search(
        "Tartu & Tallinn ☀", {"count": 30, "searchLang": "en"}
    )
    errors = []
    for query in ("malformed-json", "🌱" * 201, " "):
        with pytest.raises(BraveWebSearchError) as failure:
            await provider.search(query)
        errors.append([failure.value.status, str(failure.value)])
    assert calls == wire
    assert {"result": result, "errors": errors} == expected


async def test_molecule_search_wire_and_local_validation(search_fixture):
    endpoint, key, calls = search_fixture
    service = MoleculeWebSearch(services_url=endpoint + "/services/", api_key=key)
    search = WebSearch(BondRegistry())
    search.set_provider(service)
    result = await search.search(
        "Tartu", {"country": "ee", "count": 5, "searchLang": "et"}
    )
    assert result == {
        "query": "Tartu",
        "results": [{"title": "Hosted result", "url": "https://example.test/hosted"}],
    }
    assert calls[0] == (
        "/services/web-search/search",
        True,
        {"query": "Tartu", "country": "ee", "count": 5, "searchLang": "et"},
    )
    with pytest.raises(MoleculeServiceError) as limited:
        await search.search("limited")
    assert (
        limited.value.status,
        limited.value.error_key,
        limited.value.retry_after_seconds,
    ) == (429, "broker.error.rateLimited", 3)
    assert key not in str(limited.value)
    with pytest.raises(MoleculeServiceError) as malformed:
        await search.search("malformed")
    assert malformed.value.status == 502
    with pytest.raises(MoleculeServiceError) as oversized:
        await search.search("🌱" * 201)
    assert (oversized.value.status, oversized.value.error_key) == (
        413,
        "hostedServices.error.inputTooLarge",
    )
    with pytest.raises(MoleculeServiceError) as invalid:
        await search.search(" ")
    assert (invalid.value.status, invalid.value.error_key) == (
        400,
        "hostedServices.error.invalidInput",
    )
    with pytest.raises(MoleculeServiceError, match="MOLECULE_API_KEY"):
        await MoleculeWebSearch(services_url=endpoint, api_key="").search("Tartu")
    assert len(calls) == 4


async def test_molecule_search_matches_original_loopback(
    search_fixture, run_original_provider
):
    fixtures = os.getenv("MOLECULE_TEST_HOSTED_JS_DIR")
    if not fixtures:
        pytest.skip("The original provider dependencies are required")
    origin, key, requests = search_fixture
    services = origin + "/services/"
    queries = [
        ["Tallinn & Tartu ☀", {"country": "ee", "searchLang": "et", "count": 5}],
        ["Tartu", {"country": "", "searchLang": "", "count": 0, "other": 44}],
        ["  Tallinn  "],
        [" "],
        ["limited"],
        ["🌿" * 201],
    ]
    reference = await run_original_provider(
        "bonds/web-search/molecule",
        """
        const subject = new provider.MoleculeWebSearchProvider({
          servicesUrl: data.services, apiKey: data.key,
        });
        const results = [];
        for (const args of data.queries) {
          try { results.push(await subject.search(...args)); }
          catch (error) { results.push([error.status, error.errorKey]); }
        }
        process.stdout.write(JSON.stringify(results));
        """,
        {"services": services, "key": key, "queries": queries},
        fixtures=(fixtures,),
    )
    original_requests = requests.copy()
    requests.clear()
    provider = MoleculeWebSearch(api_key=key, services_url=services)
    actual = []
    for args in queries:
        try:
            actual.append(await provider.search(*args))
        except MoleculeServiceError as error:
            actual.append([error.status, error.error_key])
    assert actual == reference
    assert requests == original_requests


@pytest.mark.parametrize(
    ("name", "variable", "factory"),
    [
        ("Brave", "BRAVE_SEARCH_API_KEY", BraveWebSearch),
        ("Molecule", "MOLECULE_API_KEY", MoleculeWebSearch),
    ],
)
async def test_credentialed_web_search(name, variable, factory):
    if not os.getenv(variable):
        pytest.skip(f"{variable} is required for live {name} verification")
    async with asyncio.timeout(20):
        response = await factory().search("Tallinn public transit", {"count": 1})
    if not response["query"] or not response["results"]:
        pytest.fail(f"{name} returned no search results")
