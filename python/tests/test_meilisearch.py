"""Verify loopback authentication, task failures, and live Meilisearch requests."""

import json
import os
import secrets
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.meilisearch import Meilisearch


def _run_original_meilisearch(data, steps):
    source = """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { resolve } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const input = JSON.parse(readFileSync(0, 'utf8'));
        const root = pathToFileURL(process.cwd() + '/');
        const packages = {
          '@molecule/api-bond': 'infrastructure/bond',
          '@molecule/api-secrets': 'core/secrets',
        };
        registerHooks({
          resolve(name, context, next) {
            if (name === 'meilisearch') {
              return next(name, {...context, parentURL: pathToFileURL(resolve(input.dependencies, 'package.json')).href});
            }
            if (Object.hasOwn(packages, name)) {
              return next(new URL('packages/api/' + packages[name] + '/src/index.ts', root).href, context);
            }
            if (name.startsWith('.') && name.endsWith('.js') &&
                context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
            return next(name, context);
          },
        });
        const { createProvider } = await import('./packages/api/bonds/search/meilisearch/src/provider.ts');
        const provider = createProvider({host: input.host, apiKey: input.apiKey ?? ''});
    """ + steps
    run = subprocess.run(
        ["node", "--input-type=module", "-e", source],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps(data),
        capture_output=True,
        text=True,
        check=True,
        timeout=45,
    )
    return json.loads(run.stdout)


async def test_meilisearch_task_failure_scrubs_authenticated_requests(monkeypatch):
    credential = secrets.token_hex(24)
    observed = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            return

        def reply(self, status, payload):
            observed.append(
                (
                    self.command,
                    self.path,
                    self.headers.get("Authorization") == f"Bearer {credential}",
                )
            )
            raw = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.reply(202, {"taskUid": 42})

        def do_GET(self):
            if self.path == "/tasks/42":
                self.reply(
                    200,
                    {
                        "status": "failed",
                        "error": {"code": "invalid_document_id", "message": credential},
                    },
                )
            else:
                self.reply(404, {"code": "document_not_found", "message": credential})

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            monkeypatch.setenv(
                "MEILISEARCH_URL", f"http://127.0.0.1:{server.server_port}"
            )
            monkeypatch.setenv("MEILISEARCH_API_KEY", credential)
            bond = Meilisearch.from_environment()
            with pytest.raises(VendorError, match="did not complete") as failure:
                await bond.index("posts", "id", {"title": "Example"})
            sanitized = credential not in str(failure.value)
            assert sanitized
            assert await bond.get_document("posts", "a/b") is None
            assert observed == [
                ("POST", "/indexes/posts/documents?primaryKey=id", True),
                ("GET", "/tasks/42", True),
                ("GET", "/indexes/posts/documents/a%2Fb", True),
            ]
            dependencies = os.getenv("MOLECULE_TEST_MEILISEARCH_JS_DIR")
            if dependencies:
                native_requests = list(observed)
                observed.clear()
                original = _run_original_meilisearch(
                    {
                        "dependencies": dependencies,
                        "host": f"http://127.0.0.1:{server.server_port}",
                        "apiKey": credential,
                    },
                    """
                    let failure;
                    try {
                      await provider.index('posts', 'id', {title: 'Example'});
                    } catch (error) {
                      failure = error.message;
                    }
                    const missing = await provider.getDocument('posts', 'a/b');
                    if (typeof failure !== 'string' || failure.includes(input.apiKey)) {
                      throw new Error('The task error was missing or exposed credentials');
                    }
                    console.log(JSON.stringify({failure, missing}));
                    """,
                )
                assert original == {"failure": str(failure.value), "missing": None}
                assert observed == native_requests
        finally:
            server.shutdown()
            thread.join()


async def test_live_meilisearch_contract():
    host = os.getenv("MOLECULE_TEST_MEILISEARCH_URL")
    if not host:
        pytest.skip("MOLECULE_TEST_MEILISEARCH_URL is required for live search checks")
    bond = Meilisearch(host, os.getenv("MEILISEARCH_API_KEY", ""))
    name = f"py-{uuid4().hex}"
    schema = {
        "fields": {"title": "text", "kind": "keyword", "price": "number"},
        "searchableFields": ["title"],
        "filterableFields": ["kind"],
        "sortableFields": ["price"],
    }
    await bond.create_index(name, schema)
    try:
        await bond.create_index(name, schema)
        first = {"title": "<img> Desk lamp", "kind": 'Lighting "office"', "price": 10}
        second = {"title": "Bed lamp", "kind": 'Lighting "office"', "price": 4}
        await bond.index(name, "one", first)
        assert await bond.bulk_index(
            name,
            [
                {"id": "two", "document": second},
                {
                    "id": "three",
                    "document": {"title": "Couch", "kind": "Furniture", "price": 2},
                },
            ],
        ) == {"indexed": 2, "failed": 0, "errors": {}}
        assert await bond.get_document(name, "one") == first
        assert await bond.get_document(name, "absent") is None
        result = await bond.search(
            name,
            {
                "text": "lamp",
                "highlight": True,
                "filters": {"kind": 'Lighting "office"'},
                "sort": [{"field": "price", "direction": "asc"}],
                "facets": ["kind"],
            },
        )
        assert [hit["id"] for hit in result["hits"]] == ["two", "one"]
        assert result["hits"][0]["score"] > 0
        assert result["hits"][1]["highlights"]["title"] == [
            "&lt;img&gt; Desk <em>lamp</em>"
        ]
        assert result["facets"]["kind"] == [{"value": 'Lighting "office"', "count": 2}]
        page = await bond.search(name, {"text": "", "page": 2, "perPage": 1})
        assert page["total"] == 3 and page["page"] == 2 and len(page["hits"]) == 1
        suggestions = await bond.suggest(
            name, "desk", {"limit": 1, "fields": ["title"]}
        )
        assert [item["text"] for item in suggestions] == [first["title"]]
        failed = await bond.bulk_index(
            name, [{"id": "id with spaces", "document": first}]
        )
        assert failed["failed"] == 1 and failed["indexed"] == 0
        await bond.delete(name, "one")
        assert await bond.get_document(name, "one") is None
    finally:
        await bond.delete_index(name)
    with pytest.raises(VendorError) as error:
        await bond.get_document(name, "one")
    assert error.value.vendor_code == "index_not_found"



async def test_original_meilisearch_interoperates_on_live_index():
    host = os.getenv("MOLECULE_TEST_MEILISEARCH_URL")
    dependencies = os.getenv("MOLECULE_TEST_MEILISEARCH_JS_DIR")
    if not host or not dependencies:
        pytest.skip("Live Meilisearch and the pinned Node client are required")
    name = f"py-{uuid4().hex}"
    api_key = os.getenv("MEILISEARCH_API_KEY", "")
    client = Meilisearch(host, api_key)
    schema = {
        "fields": {"title": "text", "category": "keyword", "price": "number"},
        "searchableFields": ["title"],
        "filterableFields": ["category"],
        "sortableFields": ["price"],
    }
    query = {
        "text": "lamp",
        "highlight": True,
        "filters": {"category": 'Items "office"'},
        "sort": [{"field": "price", "direction": "asc"}],
        "facets": ["category"],
    }
    one = {"title": "Desk & <sample> Lamp", "category": 'Items "office"', "price": 4}
    two = {"title": "Table Lamp", "category": 'Items "office"', "price": 2}
    script = """
        const { name, schema, query } = input;
        await provider.createIndex(name, schema);
        const search = await provider.search(name, query);
        const page = await provider.search(name, {text: '', page: 2, perPage: 1});
        const suggest = await provider.suggest(name, 'desk', {fields: ['title'], limit: 1});
        const present = await provider.getDocument(name, 'one');
        const missing = await provider.getDocument(name, 'missing');
        const rejected = await provider.bulkIndex(name, [
          {id: 'with spaces', document: {title: 'Invalid fixture'}},
        ]);
        await provider.index(name, 'node', {title: 'Node writer', price: 5});
        const node = await provider.getDocument(name, 'node');
        await provider.delete(name, 'one');
        console.log(JSON.stringify({search, page, suggest, present, missing, rejected, node}));
    """
    await client.create_index(name, schema)
    try:
        await client.index(name, "one", one)
        await client.bulk_index(name, [{"id": "two", "document": two}])
        observed = {
            "search": await client.search(name, query),
            "page": await client.search(name, {"text": "", "page": 2, "perPage": 1}),
            "suggest": await client.suggest(name, "desk", {"fields": ["title"], "limit": 1}),
            "present": await client.get_document(name, "one"),
            "missing": await client.get_document(name, "missing"),
            "rejected": await client.bulk_index(
                name, [{"id": "with spaces", "document": {"title": "Invalid fixture"}}]
            ),
        }
        reference = _run_original_meilisearch(
            {
                "host": host,
                "apiKey": api_key,
                "dependencies": dependencies,
                "name": name,
                "schema": schema,
                "query": query,
            },
            script,
        )
        assert await client.get_document(name, "one") is None
        assert await client.get_document(name, "node") == reference.pop("node")
        for section in ("search", "page"):
            assert observed[section].pop("processingTimeMs") >= 0
            assert reference[section].pop("processingTimeMs") >= 0
        assert observed == reference
        assert observed["search"]["hits"][1]["highlights"] == {
            "title": ["Desk &amp; &lt;sample&gt; <em>Lamp</em>"]
        }
    finally:
        await client.delete_index(name)
