"""Verify Typesense request authentication, NDJSON, and its live search contract."""

import json
import os
import secrets
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.typesense import Typesense
from molecule_api.server import ARTICLE, USER, create_app


async def test_typesense_ndjson_retry_preserves_document_identity():
    credential = secrets.token_hex(24)
    received = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            return

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            received.append(
                (
                    self.path,
                    self.headers.get("X-TYPESENSE-API-KEY") == credential,
                    self.headers.get("Content-Type"),
                    [json.loads(line)["id"] for line in body.splitlines()],
                )
            )
            if len(received) == 1:
                payload = json.dumps({"message": credential}).encode()
                self.send_response(503)
            else:
                payload = b'{"success":true}\n{"success":false}\n'
                self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_GET(self):
            packet = {
                "found": 2,
                "hits": [
                    {"document": None, "text_match": None, "highlights": None},
                    {
                        "document": {"id": 0, "title": "Fixture"},
                        "text_match": "not a numeric score",
                    },
                ],
            }
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(packet).encode())

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            bond = Typesense(
                [
                    {
                        "host": "127.0.0.1",
                        "port": server.server_port,
                        "protocol": "http",
                    },
                    f"http://127.0.0.1:{server.server_port}",
                ],
                credential,
                retries=1,
            )
            result = await bond.bulk_index(
                "products",
                [
                    {"id": "first", "document": {"title": "First"}},
                    {"id": "second", "document": {"title": "Second"}},
                ],
            )
            assert result == {
                "indexed": 1,
                "failed": 1,
                "errors": {"second": "Typesense rejected the document."},
            }
            expected = (
                "/collections/products/documents/import?action=upsert",
                True,
                "text/plain",
                ["first", "second"],
            )
            assert received == [expected, expected]
            result = await bond.search(
                "products", {"text": "fixture", "highlight": True}
            )
            assert result["hits"] == [
                {"id": "", "score": 0, "document": {}},
                {"id": "0", "score": 0, "document": {"title": "Fixture"}},
            ]
            assert await bond.suggest("products", "fixture") == [
                {"text": "", "score": 0},
                {"text": "Fixture", "score": 0},
            ]
        finally:
            server.shutdown()
            thread.join()


def _live_bond() -> Typesense:
    host = os.getenv("MOLECULE_TEST_TYPESENSE_URL")
    credential = os.getenv("MOLECULE_TEST_TYPESENSE_KEY")
    if not host or not credential:
        pytest.skip(
            "MOLECULE_TEST_TYPESENSE_URL and MOLECULE_TEST_TYPESENSE_KEY are required for live checks"
        )
    return Typesense([host], credential)


async def test_live_typesense_contract():
    bond = _live_bond()
    name = f"test_{uuid4().hex}"
    schema = {
        "fields": {"title": "text", "kind": "keyword", "price": "number"},
        "filterableFields": ["kind", "price"],
        "sortableFields": ["price"],
    }
    await bond.create_index(name, schema)
    try:
        await bond.create_index(name, schema)
        first = {
            "title": "<img> Desk lamp",
            "kind": "Lighting (office, indoor)",
            "price": 10,
        }
        second = {"title": "Bed lamp", "kind": "Lighting (office, indoor)", "price": 4}
        await bond.index(name, "one", first)
        indexed = await bond.bulk_index(
            name,
            [
                {"id": "two", "document": second},
                {
                    "id": "three",
                    "document": {"title": "Couch", "kind": "Furniture", "price": 2},
                },
                {
                    "id": "invalid",
                    "document": {"title": "Missing price", "kind": "Furniture"},
                },
            ],
        )
        assert indexed["indexed"] == 2 and indexed["failed"] == 1
        assert set(indexed["errors"]) == {"invalid"}
        assert await bond.get_document(name, "one") == first
        assert await bond.get_document(name, "absent") is None
        result = await bond.search(
            name,
            {
                "text": "lamp",
                "highlight": True,
                "filters": {"kind": "Lighting (office, indoor)"},
                "sort": [{"field": "price", "direction": "asc"}],
                "facets": ["kind"],
            },
        )
        assert [hit["id"] for hit in result["hits"]] == ["two", "one"]
        assert result["hits"][0]["score"] > 0
        assert result["hits"][1]["highlights"]["title"] == [
            "&lt;img&gt; Desk <em>lamp</em>"
        ]
        assert result["facets"]["kind"] == [
            {"value": "Lighting (office, indoor)", "count": 2}
        ]
        page = await bond.search(name, {"text": " ", "page": 2, "perPage": 1})
        assert page["total"] == 3 and page["page"] == 2 and len(page["hits"]) == 1
        one = await bond.search(name, {"text": "", "filters": {"price": 10}})
        assert [hit["id"] for hit in one["hits"]] == ["one"]
        suggestions = await bond.suggest(
            name, "desk", {"fields": ["title"], "fuzzy": True, "limit": 1}
        )
        assert [item["text"] for item in suggestions] == [first["kind"]]
        assert await bond.suggest(name, "lighting", {"fields": ["title"]}) == []
        await bond.delete(name, "one")
        assert await bond.get_document(name, "one") is None
        batch = [
            {
                "id": f"item-{index}",
                "document": {"title": "Book", "kind": "Books", "price": index},
            }
            for index in range(260)
        ]
        assert (await bond.bulk_index(name, batch))["indexed"] == 260
        wide = await bond.search(
            name,
            {
                "text": "book",
                "perPage": 260,
                "sort": [{"field": "price", "direction": "asc"}],
            },
        )
        assert [hit["id"] for hit in wide["hits"]] == [entry["id"] for entry in batch]
    finally:
        await bond.delete_index(name)


def test_live_typesense_article_tag_arrays():
    provider = _live_bond()
    bonds = BondRegistry()
    credential = secrets.token_hex(32)
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("jwt", JwtSessionTokens(credential, credential, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("search", provider)
    with TestClient(create_app(bonds, [USER, ARTICLE])) as client:
        account = client.post(
            "/api/users", json={"username": "writer", "password": "valid-password"}
        )
        assert account.status_code == 201
        auth = {"Authorization": account.headers["authorization"]}
        created = client.post(
            "/api/articles", headers=auth, json={"title": "No tags", "body": "Example"}
        )
        assert created.status_code == 201
        try:
            tagged = client.post(
                "/api/articles",
                headers=auth,
                json={
                    "title": "With tags",
                    "body": "Example",
                    "tagList": ["orchards"],
                },
            )
            assert tagged.status_code == 201
            search = client.get("/api/articles", params={"q": "orch"})
            assert search.status_code == 200
            assert [item["slug"] for item in search.json()["data"]] == ["with-tags"]
        finally:
            assert client.portal is not None
            client.portal.call(provider.delete_index, "articles")



async def test_original_typesense_provider_shares_live_collection():
    node_dependencies = os.getenv("MOLECULE_TEST_TYPESENSE_JS_DIR")
    if not node_dependencies:
        pytest.skip("The pinned Node Typesense client is required")
    native = _live_bond()
    host = os.environ["MOLECULE_TEST_TYPESENSE_URL"]
    credential = os.environ["MOLECULE_TEST_TYPESENSE_KEY"]
    name = f"parity_{uuid4().hex}"
    schema = {
        "fields": {"title": "text", "tags": "text", "kind": "keyword", "price": "number"},
        "filterableFields": ["kind", "price"],
        "sortableFields": ["price"],
    }
    query = {
        "text": "lamp",
        "highlight": True,
        "filters": {"kind": "Lighting (office)"},
        "sort": [{"field": "price", "direction": "asc"}],
        "facets": ["kind"],
    }
    wide = {
        "text": "book", "perPage": 260, "sort": [{"field": "price", "direction": "asc"}]
    }
    script = """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { resolve } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const cfg = JSON.parse(readFileSync(0, 'utf8'));
        const root = pathToFileURL(process.cwd() + '/');
        const packages = {
          '@molecule/api-bond': 'infrastructure/bond',
          '@molecule/api-secrets': 'core/secrets',
        };
        registerHooks({
          resolve(name, context, next) {
            if (name === 'typesense') return next(name, {
              ...context, parentURL: pathToFileURL(resolve(cfg.nodeDependencies, 'package.json')).href,
            });
            if (Object.hasOwn(packages, name)) {
              return next(new URL('packages/api/' + packages[name] + '/src/index.ts', root).href, context);
            }
            if (name.startsWith('.') && name.endsWith('.js') &&
                context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
            return next(name, context);
          },
        });
        let stage = 'load';
        try {
          const { createProvider } = await import('./packages/api/bonds/search/typesense/src/provider.ts');
          const url = new URL(cfg.host);
          const node = {host: url.hostname, port: Number(url.port), protocol: url.protocol.slice(0, -1)};
          const provider = createProvider({nodes: [node], apiKey: cfg.credential, numRetries: 0});
          const { name } = cfg;
          stage = 'create';
          await provider.createIndex(name, cfg.schema);
          stage = 'search';
          const search = await provider.search(name, cfg.query);
          stage = 'wide';
          const wide = await provider.search(name, cfg.wide);
          stage = 'suggest';
          const suggestion = await provider.suggest(name, 'desk', {fields: ['title'], limit: 1, fuzzy: true});
          stage = 'bulk';
          const invalid = await provider.bulkIndex(name, [
            {id: 'missing-price', document: {title: 'Invalid', kind: 'Other'}},
          ]);
          stage = 'read';
          const result = {
            search, wide: wide.hits.map((hit) => hit.id), suggestion, invalid,
            absent: await provider.getDocument(name, 'missing'),
            present: await provider.getDocument(name, 'desk'),
          };
          stage = 'index';
          await provider.index(name, 'node', {title: 'Node title', tags: ['Text', 'array'], kind: 'Other', price: 1});
          stage = 'delete';
          await provider.delete(name, 'desk');
          console.log(JSON.stringify(result));
        } catch (error) {
          console.error(JSON.stringify([stage, error?.name, error?.httpStatus ?? null]));
          process.exitCode = 1;
        }
    """
    await native.create_index(name, schema)
    try:
        await native.bulk_index(name, [
            {"id": "desk", "document": {
                "kind": "Lighting (office)", "title": "<sample> Desk Lamp", "price": 8,
            }},
            {"id": "bed", "document": {
                "kind": "Lighting (office)", "title": "Bed Lamp", "price": 3,
            }},
            *[
                {"id": f"book-{index}", "document": {
                    "kind": "Books", "title": "Book", "price": index,
                }}
                for index in range(260)
            ],
        ])
        observed = {
            "search": await native.search(name, query),
            "wide": [row["id"] for row in (await native.search(name, wide))["hits"]],
            "suggestion": await native.suggest(
                name, "desk", {"fields": ["title"], "limit": 1, "fuzzy": True}
            ),
            "invalid": await native.bulk_index(name, [
                {"id": "missing-price", "document": {"title": "Invalid", "kind": "Other"}}
            ]),
            "absent": await native.get_document(name, "missing"),
            "present": await native.get_document(name, "desk"),
        }
        run = subprocess.run(
            ["node", "--input-type=module", "-e", script],
            cwd=Path(__file__).resolve().parents[2],
            input=json.dumps({
                "host": host, "credential": credential, "name": name, "schema": schema,
                "query": query, "wide": wide, "nodeDependencies": node_dependencies,
            }),
            capture_output=True,
            text=True,
            timeout=40,
        )
        if run.returncode:
            diagnostic = None
            try:
                stage, _, status = json.loads(run.stderr.splitlines()[-1])
                if stage in ("load", "create", "search", "wide", "suggest", "bulk", "read", "index", "delete"):
                    diagnostic = (stage, status if type(status) is int else None)
            except (IndexError, TypeError, ValueError):
                pass
            pytest.fail(f"Original Typesense client failed ({run.returncode}, {diagnostic})")
        original = json.loads(run.stdout)
        for result in (observed, original):
            assert result["search"].pop("processingTimeMs") >= 0
            for item in [*result["search"]["hits"], *result["suggestion"]]:
                item["score"] = float(item["score"])
        assert observed == original
        assert len(original["wide"]) == 260
        assert original["search"]["hits"][1]["highlights"]["title"] == [
            "&lt;sample&gt; Desk <em>Lamp</em>"
        ]
        assert await native.get_document(name, "desk") is None
        assert await native.get_document(name, "node") == {
            "title": "Node title", "tags": ["Text", "array"], "kind": "Other", "price": 1,
        }
    finally:
        await native.delete_index(name)
