"""Verify Elasticsearch authentication and its live indexing and query contract."""

import json
import os
import secrets
import subprocess
from base64 import b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.elasticsearch import Elasticsearch
from molecule_api.bonds.json_http import VendorError


_NODE_PROVIDER_LOADER = """
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    import { resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const cfg = JSON.parse(readFileSync(0, 'utf8'));
    const root = pathToFileURL(process.cwd() + '/');
    const packages = {
      '@molecule/api-proxy-agent': 'utilities/proxy-agent',
    };
    const dependencyRoot = {
      '@elastic/elasticsearch': cfg.dependencies,
      'http-proxy-agent': cfg.proxyDependencies,
      'https-proxy-agent': cfg.proxyDependencies,
      'proxy-from-env': cfg.proxyDependencies,
    };
    registerHooks({
      resolve(name, context, next) {
        if (Object.hasOwn(dependencyRoot, name)) return next(name, {
          ...context, parentURL: pathToFileURL(resolve(dependencyRoot[name], 'package.json')).href,
        });
        if (Object.hasOwn(packages, name)) {
          return next(new URL('packages/api/' + packages[name] + '/src/index.ts', root).href, context);
        }
        if (name.startsWith('.') && name.endsWith('.js') &&
            context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
        return next(name, context);
      },
    });
    const loadProvider = () => import('./packages/api/bonds/search/elasticsearch/src/provider.ts');
"""


@pytest.mark.parametrize("runtime", ["python", "node"])
async def test_elasticsearch_authentication_failures_keep_provider_return_data_private(
    monkeypatch, runtime,
):
    dependencies = os.getenv("MOLECULE_TEST_ELASTICSEARCH_JS_DIR")
    proxy_dependencies = os.getenv("MOLECULE_TEST_ELASTICSEARCH_PROXY_JS_DIR")
    if runtime == "node" and not (dependencies and proxy_dependencies):
        pytest.skip("The pinned Node Elasticsearch client is required")
    credential = secrets.token_hex(24)
    username = "service-account"
    basic = b64encode(f"{username}:{credential}".encode()).decode("ascii")
    authenticated = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            return

        def do_GET(self):
            expected = f"ApiKey {credential}" if not authenticated else f"Basic {basic}"
            authenticated.append(self.headers.get("Authorization") == expected)
            payload = json.dumps({"error": {"reason": credential}}).encode()
            self.send_response(401)
            self.send_header("X-Elastic-Product", "Elasticsearch")
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            if runtime == "python":
                monkeypatch.setenv("ELASTICSEARCH_URL", url)
                monkeypatch.setenv("ELASTICSEARCH_API_KEY", credential)
                monkeypatch.setenv("ELASTICSEARCH_USERNAME", username)
                monkeypatch.setenv("ELASTICSEARCH_PASSWORD", credential)
                with pytest.raises(VendorError, match="rejected authentication") as error:
                    await Elasticsearch.from_environment().get_document("posts", "id")
                assert error.value.status == 401
                sanitized = credential not in str(error.value)
                assert sanitized
                monkeypatch.delenv("ELASTICSEARCH_API_KEY")
                with pytest.raises(VendorError, match="rejected authentication"):
                    await Elasticsearch.from_environment().get_document("posts", "id")
            else:
                script = _NODE_PROVIDER_LOADER + """
                    const { createProvider } = await loadProvider();
                    for (const apiKey of [cfg.credential, '']) {
                      const provider = createProvider({node: cfg.url, apiKey,
                        username: cfg.username, password: cfg.credential, maxRetries: 0});
                      try {
                        await provider.getDocument('posts', 'id');
                        process.exitCode = 1;
                      } catch (error) {
                        if (!error.message.includes('HTTP 401') ||
                            error.message.includes(cfg.credential) || error.cause !== undefined) {
                          process.exitCode = 2;
                        }
                      }
                    }
                """
                run = subprocess.run(
                    ["node", "--input-type=module", "-e", script],
                    cwd=Path(__file__).resolve().parents[2],
                    input=json.dumps({
                        "url": url, "username": username, "credential": credential,
                        "dependencies": dependencies, "proxyDependencies": proxy_dependencies,
                    }),
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                assert run.returncode == 0
            assert authenticated == [True, True]
        finally:
            server.shutdown()
            thread.join()


async def test_live_elasticsearch_contract():
    host = os.getenv("MOLECULE_TEST_ELASTICSEARCH_URL")
    if not host:
        pytest.skip(
            "MOLECULE_TEST_ELASTICSEARCH_URL is required for live search checks"
        )
    provider = Elasticsearch(host, index_prefix="test")
    name = uuid4().hex
    with pytest.raises(ValueError, match="keyword"):
        await provider.create_index(
            name, {"fields": {"title": "text"}, "filterableFields": ["title"]}
        )
    schema = {
        "fields": {"title": "text", "kind": "keyword", "price": "number"},
        "filterableFields": ["kind"],
        "sortableFields": ["price"],
    }
    await provider.create_index(name, schema)
    try:
        await provider.create_index(name, schema)
        first = {"title": "<img> Desk lamp", "kind": "Lighting", "price": 10}
        second = {"title": "Bed lamp", "kind": "Lighting", "price": 4}
        await provider.index(name, "one", first)
        indexed = await provider.bulk_index(
            name,
            [
                {"id": "two", "document": second},
                {
                    "id": "three",
                    "document": {"title": "Couch", "kind": "Furniture", "price": 2},
                },
                {"id": "bad", "document": {"title": "Bad", "price": "wrong"}},
            ],
        )
        assert (
            indexed["indexed"] == 2
            and indexed["failed"] == 1
            and set(indexed["errors"]) == {"bad"}
        )
        assert await provider.get_document(name, "one") == first
        assert await provider.get_document(name, "missing") is None
        result = await provider.search(
            name,
            {
                "text": "lamp",
                "highlight": True,
                "filters": {"kind": "Lighting"},
                "sort": [{"field": "price", "direction": "asc"}],
                "facets": ["kind"],
            },
        )
        assert [hit["id"] for hit in result["hits"]] == ["two", "one"]
        assert result["hits"][1]["highlights"]["title"] == [
            "&lt;img&gt; Desk <em>lamp</em>"
        ]
        assert result["facets"]["kind"] == [{"value": "Lighting", "count": 2}]
        page = await provider.search(name, {"text": " ", "page": 2, "perPage": 1})
        assert page["total"] == 3 and page["page"] == 2 and len(page["hits"]) == 1
        suggestions = await provider.suggest(
            name, "des", {"fields": ["title"], "limit": 1}
        )
        assert [item["text"] for item in suggestions] == [first["title"]]
        await provider.delete(name, "one")
        assert await provider.get_document(name, "one") is None
    finally:
        await provider.delete_index(name)


async def test_original_elasticsearch_provider_shares_live_index():
    host = os.getenv("MOLECULE_TEST_ELASTICSEARCH_URL")
    dependencies = os.getenv("MOLECULE_TEST_ELASTICSEARCH_JS_DIR")
    proxy_dependencies = os.getenv("MOLECULE_TEST_ELASTICSEARCH_PROXY_JS_DIR")
    if not host or not dependencies or not proxy_dependencies:
        pytest.skip("The live Elasticsearch Docker service and pinned Node client are required")
    name = uuid4().hex
    provider = Elasticsearch(host, index_prefix="shared")
    schema = {
        "fields": {"title": "text", "category": "keyword", "price": "number"},
        "filterableFields": ["category"],
        "sortableFields": ["price"],
    }
    query = {
        "text": "Lamp", "highlight": True, "filters": {"category": "Lighting"},
        "sort": [{"field": "price", "direction": "asc"}], "facets": ["category"],
    }
    seed = [
        {"id": "desk", "document": {"title": "<sample> Desk Lamp", "category": "Lighting", "price": 8}},
        {"id": "bed", "document": {"title": "Bed Lamp", "category": "Lighting", "price": 2}},
        {"id": "chair", "document": {"title": "Chair", "category": "Furniture", "price": 3}},
    ]
    failed = [{"id": "__proto__", "document": {"title": "Invalid", "price": "not-number"}}]
    script = _NODE_PROVIDER_LOADER + """
        let stage = 'load';
        try {
          const { createProvider } = await loadProvider();
          const node = createProvider({node: cfg.host, indexPrefix: 'shared',
                                      apiKey: '', username: '', password: '', maxRetries: 0});
          stage = 'create';
          await node.createIndex(cfg.name, cfg.schema);
          stage = 'search';
          const search = await node.search(cfg.name, cfg.query);
          const browse = await node.search(cfg.name, {text: '   ', page: 2, perPage: 1,
                                                      sort: [{field: 'price', direction: 'asc'}]});
          const suggest = await node.suggest(cfg.name, 'des', {fields: ['title'], limit: 1});
          const missing = await node.getDocument(cfg.name, 'missing');
          stage = 'bulk';
          const failed = await node.bulkIndex(cfg.name, cfg.failed);
          stage = 'write';
          await node.index(cfg.name, 'node', {title: 'Node record', category: 'Example', price: 4});
          await node.delete(cfg.name, 'desk');
          console.log(JSON.stringify({search, browse, suggest, missing, failed}));
        } catch (error) {
          console.error(JSON.stringify([stage, error?.statusCode ?? null]));
          process.exitCode = 1;
        }
    """
    await provider.create_index(name, schema)
    try:
        assert (await provider.bulk_index(name, seed))["indexed"] == 3
        results = {
            "search": await provider.search(name, query),
            "browse": await provider.search(name, {
                "text": "   ", "page": 2, "perPage": 1,
                "sort": [{"field": "price", "direction": "asc"}],
            }),
            "suggest": await provider.suggest(name, "des", {"fields": ["title"], "limit": 1}),
            "missing": await provider.get_document(name, "missing"),
            "failed": await provider.bulk_index(name, failed),
        }
        run = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=Path(__file__).resolve().parents[2],
            input=json.dumps({
                "host": host, "name": name, "schema": schema, "query": query, "failed": failed,
                "dependencies": dependencies, "proxyDependencies": proxy_dependencies,
            }),
            capture_output=True,
            text=True,
            timeout=30,
        )
        if run.returncode:
            diagnostic = None
            try:
                stage, status = json.loads(run.stderr.splitlines()[-1])
                if stage in ("load", "create", "search", "bulk", "write"):
                    diagnostic = (stage, status if type(status) is int else None)
            except (IndexError, TypeError, ValueError):
                pass
            pytest.fail(f"Original Elasticsearch provider failed ({run.returncode}, {diagnostic})")
        original = json.loads(run.stdout)
        for report in (original, results):
            for key in ("search", "browse"):
                assert report[key].pop("processingTimeMs") >= 0
        assert original == results
        assert await provider.get_document(name, "desk") is None
        assert await provider.get_document(name, "node") == {
            "title": "Node record", "category": "Example", "price": 4,
        }
    finally:
        await provider.delete_index(name)
