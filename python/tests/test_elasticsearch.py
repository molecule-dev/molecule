"""Verify Elasticsearch authentication and its live indexing and query contract."""

import json
import os
import secrets
from base64 import b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from uuid import uuid4

import pytest

from molecule_api.bonds.elasticsearch import Elasticsearch
from molecule_api.bonds.json_http import VendorError


async def test_elasticsearch_authentication_failures_keep_provider_return_data_private(
    monkeypatch,
):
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
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            monkeypatch.setenv(
                "ELASTICSEARCH_URL", f"http://127.0.0.1:{server.server_port}"
            )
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
