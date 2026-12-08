"""Verify dense vector service protocols and locally running Chroma."""

import asyncio
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest

from molecule_api.bonds.chroma_vector_store import ChromaVectorStore
from molecule_api.bonds.pinecone_vector_store import PineconeVectorStore
from molecule_api.bonds.vector_wire import VectorStoreError


@pytest.mark.parametrize(
    ("metric", "expected"),
    [("cosine", [1, 0]), ("euclidean", [1, 1 / 3]), ("inner_product", [0, -1])],
)
async def test_live_chroma_collections_ranking_and_filters(metric, expected):
    base = os.getenv("MOLECULE_TEST_CHROMA_URL")
    if not base:
        pytest.skip("MOLECULE_TEST_CHROMA_URL is required for live Chroma tests")
    prefix = f"parity_{uuid4().hex}_"
    store = ChromaVectorStore(base_url=base, api_key="", collection_prefix=prefix)
    collection = {"name": "docs", "dimension": 2, "metric": metric}
    try:
        await store.create_collection(collection)
        try:
            assert await store.list_collections() == ["docs"]
            with pytest.raises(VectorStoreError):
                await store.create_collection(collection)
            await store.upsert(
                {
                    "collection": "docs",
                    "records": [
                        {
                            "id": "article",
                            "embedding": [1, 0],
                            "metadata": {
                                "kind": "docs",
                                "rank": 4,
                                "nested": {"ignored": True},
                            },
                            "content": "Molecule",
                        },
                        {"id": "unannotated", "embedding": [0, 1]},
                    ],
                }
            )
            query = {"collection": "docs", "embedding": [1, 0]}
            matches = await store.query(query)
            assert [item["record"]["id"] for item in matches] == [
                "article",
                "unannotated",
            ]
            assert [item["score"] for item in matches] == pytest.approx(expected)
            assert (
                await store.query(
                    {
                        **query,
                        "filter": [
                            {"field": "rank", "operator": "gte", "value": 3},
                            {
                                "field": "kind",
                                "operator": "in",
                                "value": ["docs", "notes"],
                            },
                        ],
                        "minScore": expected[0],
                        "topK": 1,
                    }
                )
                == matches[:1]
            )
            with pytest.raises(ValueError, match="dimension"):
                await store.upsert(
                    {
                        "collection": "docs",
                        "records": [{"id": "article", "embedding": [1]}],
                    }
                )
            assert await store.fetch(
                {"collection": "docs", "ids": ["article", "missing"]}
            ) == [
                {
                    "id": "article",
                    "embedding": [1, 0],
                    "metadata": {"kind": "docs", "rank": 4},
                    "content": "Molecule",
                }
            ]
            await store.delete({"collection": "docs", "ids": ["article"]})
            assert await store.fetch({"collection": "docs", "ids": ["article"]}) == []
        finally:
            await store.delete_collection("docs")
        assert await store.list_collections() == []
    finally:
        await store.close()


async def test_live_chroma_shares_collection_with_original_sdk(run_original_provider):
    base = os.getenv("MOLECULE_TEST_CHROMA_URL")
    node_fixture = os.getenv("MOLECULE_TEST_VECTOR_JS_DIR")
    if not base or not node_fixture:
        pytest.skip("Live Chroma and the pinned Node SDK are required")
    prefix = f"parity_{uuid4().hex}_"
    args = {"base": base, "prefix": prefix}
    store = ChromaVectorStore(base_url=base, api_key="", collection_prefix=prefix)
    original_script = """
        const endpoint = new URL(data.base);
        const store = provider.createProvider({host:endpoint.hostname, port:Number(endpoint.port),
          collectionPrefix:data.prefix});
        if (data.create) {
          await store.createCollection({name:'docs',dimension:2,metric:'inner_product'});
          await store.upsert({collection:'docs',records:[{id:'node',embedding:[1,0],
            metadata:{category:'fixture',rank:10,nested:{discarded:true}},content:'Original client'}]});
          console.log(JSON.stringify(await store.listCollections()));
        } else {
          const query = await store.query({collection:'docs',embedding:[0,1],topK:1,
            filter:[{field:'rank',operator:'gte',value:20}]});
          const found = await store.fetch({collection:'docs',ids:['python','missing']});
          await store.delete({collection:'docs',ids:['node']});
          console.log(JSON.stringify({query,found}));
        }
        """
    try:
        assert await run_original_provider(
            "bonds/ai-vector-store/chroma", original_script, {**args, "create": True},
            fixtures=(node_fixture,),
        ) == ["docs"]
        original_record = {
            "id": "node", "embedding": [1, 0],
            "metadata": {"category": "fixture", "rank": 10}, "content": "Original client",
        }
        assert await store.fetch({"collection": "docs", "ids": ["node"]}) == [original_record]
        native_record = {
            "id": "python", "embedding": [0, 1],
            "metadata": {"rank": 20}, "content": "Python client",
        }
        await store.upsert({"collection": "docs", "records": [native_record]})
        reply = await run_original_provider(
            "bonds/ai-vector-store/chroma", original_script, {**args, "create": False},
            fixtures=(node_fixture,),
        )
        assert reply == {"query": [{"record": native_record, "score": 0}], "found": [native_record]}
        assert await store.fetch({"collection": "docs", "ids": ["node"]}) == []
    finally:
        try:
            if "docs" in await store.list_collections():
                await store.delete_collection("docs")
        finally:
            await store.close()


@pytest.fixture
def vector_receiver():
    calls = []
    key = uuid4().hex
    records = {}
    pending = True

    class Receiver(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def handle_call(self):
            nonlocal pending
            address = urlsplit(self.path)
            path = address.path
            query = parse_qs(address.query)
            size = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(size)) if size else None
            if path.startswith("/api/v2/"):
                authorized = (
                    self.headers.get("Authorization") == f"Bearer {key}"
                    and not address.query
                )
            else:
                authorized = (
                    self.headers.get("Api-Key") == key
                    and self.headers.get("X-Pinecone-API-Version") == "2026-04"
                )
            calls.append((self.command, path, query, payload, authorized))
            status = 200
            host = f"http://127.0.0.1:{self.server.server_port}"
            index = {
                "name": "fixture-docs",
                "host": host,
                "metric": "euclidean",
                "dimension": 2,
                "status": {"ready": True},
            }
            if not authorized:
                status, result = 401, {}
            elif path.startswith("/api/v2/"):
                status, result = 401, {"message": key}
            elif path == "/indexes" and self.command == "POST":
                status, result = 201, {**index, "status": {"ready": False}}
            elif path == "/indexes":
                result = {
                    "indexes": [index, {"name": "unrelated"}, {"name": "fixture-abc"}]
                }
            elif path == "/indexes/fixture-docs" and self.command == "DELETE":
                status, result = 202, {}
            elif path == "/indexes/fixture-docs":
                if pending:
                    pending = False
                    status, result = 404, {"message": key}
                else:
                    result = index
            elif path == "/indexes/fixture-untrusted":
                result = {**index, "host": "https://example.invalid"}
            elif path == "/vectors/upsert":
                records.update((item["id"], item) for item in payload["vectors"])
                result = {"upsertedCount": len(payload["vectors"])}
            elif path == "/vectors/fetch":
                result = {
                    "vectors": {
                        item: records[item] for item in query["ids"] if item in records
                    }
                }
            elif path == "/vectors/delete":
                for item in payload["ids"]:
                    records.pop(item, None)
                result = {}
            elif path == "/query":
                result = {
                    "matches": [
                        {**records["a+1"], "score": 0.25},
                        {**records["row-1"], "score": 2.0},
                    ]
                }
            else:
                status, result = 404, {}
            reply = json.dumps(result).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

        do_GET = handle_call
        do_POST = handle_call
        do_DELETE = handle_call

    with ThreadingHTTPServer(("127.0.0.1", 0), Receiver) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", key, calls
        finally:
            server.shutdown()
            thread.join(timeout=5)


async def test_pinecone_agrees_with_original_sdk_on_authenticated_transport(
    vector_receiver, run_original_provider,
):
    node_fixture = os.getenv("MOLECULE_TEST_VECTOR_JS_DIR")
    if not node_fixture:
        pytest.skip("The pinned Pinecone SDK fixture is required")
    url, key, calls = vector_receiver
    store = PineconeVectorStore(base_url=url, api_key=key, index_prefix="fixture-", readiness_interval=0)
    python_row = {"id": "row-1", "embedding": [0, 1], "metadata": {"kind": "note"}}
    node_row = {"id": "a+1", "embedding": [1, 0], "content": "Original", "metadata": {"kind": "article"}}
    try:
        await store.create_collection({"name": "docs", "dimension": 2, "metric": "euclidean"})
        await store.upsert({"collection": "docs", "records": [python_row]})
        start = len(calls)
        original = await run_original_provider("bonds/ai-vector-store/pinecone", """
            const nativeFetch = globalThis.fetch.bind(globalThis);
            const fixture = new URL(data.url);
            globalThis.fetch = (input, init) => {
              const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
              if (url.origin === 'https://api.pinecone.io') {
                if (url.pathname.startsWith('//')) throw new Error('Invalid fixture request path');
                return nativeFetch(new URL(url.pathname + url.search, fixture), init);
              }
              if (url.origin === fixture.origin) return nativeFetch(input, init);
              throw new Error('Unexpected Pinecone network destination');
            };
            const store = provider.createProvider({apiKey:data.key, indexPrefix:'fixture-'});
            await store.upsert({collection:'docs',records:[data.row]});
            const query = await store.query({collection:'docs',embedding:[1,0],topK:2,minScore:0.7,
              filter:[{field:'kind',operator:'eq',value:'article'}]});
            const fetched = await store.fetch({collection:'docs',ids:['a+1','row-1']});
            const names = await store.listCollections();
            await store.delete({collection:'docs',ids:['row-1']});
            console.log(JSON.stringify({query,names,fetched:fetched.sort((a,b)=>a.id.localeCompare(b.id))}));
            """, {"url": url, "key": key, "row": node_row}, fixtures=(node_fixture,))
        assert original == {
            "query": [{"record": node_row, "score": 0.8}],
            "names": ["abc", "docs"], "fetched": [node_row, python_row],
        }
        node_requests = calls[start:]
        assert node_requests and all(call[-1] for call in node_requests)
        assert await store.fetch({"collection": "docs", "ids": ["a+1", "row-1"]}) == [node_row]
    finally:
        await store.close()


async def test_pinecone_control_data_batching_and_private_endpoints(
    vector_receiver, caplog
):
    url, key, calls = vector_receiver
    store = PineconeVectorStore(
        base_url=url,
        api_key=key,
        index_prefix="fixture-",
        readiness_interval=0,
        region="eu-west-1",
    )
    try:
        await store.create_collection(
            {"name": "docs", "dimension": 2, "metric": "euclidean"}
        )
        assert calls[:3] == [
            (
                "POST",
                "/indexes",
                {},
                {
                    "name": "fixture-docs",
                    "dimension": 2,
                    "metric": "euclidean",
                    "spec": {"serverless": {"cloud": "aws", "region": "eu-west-1"}},
                },
                True,
            ),
            ("GET", "/indexes/fixture-docs", {}, None, True),
            ("GET", "/indexes/fixture-docs", {}, None, True),
        ]
        assert await store.list_collections() == ["abc", "docs"]
        item = {
            "id": "a+1",
            "embedding": [1, 0],
            "metadata": {"kind": "article", "tags": ["api", "portable"]},
            "content": "Text",
        }
        rows = [item] + [{"id": f"row-{i}", "embedding": [0, 1]} for i in range(1, 101)]
        await store.upsert({"collection": "docs", "records": rows})
        writes = [
            payload["vectors"]
            for _, path, _, payload, _ in calls
            if path == "/vectors/upsert"
        ]
        assert [len(batch) for batch in writes] == [100, 1]
        assert writes[0][0] == {
            "id": "a+1",
            "values": [1, 0],
            "metadata": {
                "kind": "article",
                "tags": ["api", "portable"],
                "_content": "Text",
            },
        }
        with pytest.raises(ValueError, match="dimension"):
            await store.upsert(
                {
                    "collection": "docs",
                    "records": [*rows, {"id": "invalid", "embedding": [1]}],
                }
            )
        assert len([1 for _, path, *_ in calls if path == "/vectors/upsert"]) == 2

        results = await store.query(
            {
                "collection": "docs",
                "embedding": [1, 0],
                "topK": 2,
                "minScore": 0.7,
                "filter": [
                    {"field": "kind", "operator": "eq", "value": "article"},
                    {"field": "tags", "operator": "in", "value": ["api"]},
                ],
            }
        )
        assert results == [{"record": item, "score": 0.8}]
        assert calls[-1][3] == {
            "vector": [1, 0],
            "topK": 2,
            "includeMetadata": True,
            "includeValues": True,
            "filter": {
                "$and": [{"kind": {"$eq": "article"}}, {"tags": {"$in": ["api"]}}]
            },
        }
        assert await store.fetch({"collection": "docs", "ids": ["a+1", "absent"]}) == [
            item
        ]
        assert calls[-1][2] == {"ids": ["a+1", "absent"]}
        await store.delete({"collection": "docs", "ids": ["a+1"]})
        assert await store.fetch({"collection": "docs", "ids": ["a+1"]}) == []
        await store.delete_collection("docs")

        with pytest.raises(VectorStoreError, match="invalid data endpoint"):
            await store.fetch({"collection": "untrusted", "ids": ["a"]})
        assert calls[-1][1] == "/indexes/fixture-untrusted"
        assert all(auth for *_, auth in calls)
        assert key not in caplog.text
    finally:
        await store.close()


async def test_vector_authentication_failures_are_redacted(vector_receiver, caplog):
    base, key, calls = vector_receiver
    pinecone = PineconeVectorStore(base_url=base, api_key="")
    chroma = ChromaVectorStore(
        base_url=base, api_key=key, tenant="fixture team", database="db"
    )
    try:
        with pytest.raises(VectorStoreError, match="Set PINECONE_API_KEY"):
            await pinecone.list_collections()
        assert calls == []
        with pytest.raises(VectorStoreError, match="HTTP 401") as exc:
            await chroma.delete_collection("docs")
        assert calls == [
            (
                "DELETE",
                "/api/v2/tenants/fixture%20team/databases/db/collections/mol_docs",
                {},
                None,
                True,
            )
        ]
        assert key not in str(exc.value) + caplog.text
    finally:
        await pinecone.close()
        await chroma.close()


async def test_pinecone_vendor_round_trip():
    if not os.getenv("PINECONE_API_KEY"):
        pytest.skip("PINECONE_API_KEY is unavailable")
    name = f"test-{uuid4().hex[:12]}"
    store = PineconeVectorStore(index_prefix="molecule-parity-")
    try:
        await store.create_collection({"name": name, "dimension": 2})
        try:
            await store.upsert(
                {
                    "collection": name,
                    "records": [{"id": "a", "embedding": [1, 0], "content": "Test"}],
                }
            )
            matches = []
            for _ in range(20):
                matches = await store.query(
                    {"collection": name, "embedding": [1, 0], "topK": 1}
                )
                if matches:
                    break
                await asyncio.sleep(1)
            assert matches and matches[0]["record"]["content"] == "Test"
            await store.delete({"collection": name, "ids": ["a"]})
        finally:
            await store.delete_collection(name)
    finally:
        await store.close()
