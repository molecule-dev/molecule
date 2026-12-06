"""Verify loopback authentication, task failures, and live Meilisearch requests."""

import json
import os
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.meilisearch import Meilisearch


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
        finally:
            server.shutdown()
            thread.join()


async def test_live_meilisearch_contract():
    host = os.getenv("MOLECULE_TEST_MEILISEARCH_URL")
    if not host:
        pytest.skip("MOLECULE_TEST_MEILISEARCH_URL is required for live search checks")
    bond = Meilisearch(host)
    name = f"test_{uuid4().hex}"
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
