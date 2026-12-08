"""Run the same vector collection contract in memory and on PostgreSQL."""

import asyncio
import json
import os
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest

from molecule_api.ai_vector_store import AIVectorStore
from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_vector_store import MemoryVectorStore
from molecule_api.bonds.pgvector_store import PgvectorStore


@asynccontextmanager
async def _postgres_schema():
    dsn = os.getenv("MOLECULE_TEST_PGVECTOR_URL")
    if not dsn:
        pytest.skip("MOLECULE_TEST_PGVECTOR_URL is required for live pgvector tests")
    schema = f"parity_vectors_{uuid4().hex}"
    connection = await asyncpg.connect(dsn)
    try:
        await connection.execute(f'CREATE SCHEMA "{schema}"')
        yield dsn, schema
    finally:
        await connection.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        await connection.close()


@pytest.fixture
async def postgres_vectors():
    async with _postgres_schema() as schema:
        yield schema


@pytest.fixture(params=["memory", "pgvector"])
async def vector_store(request):
    if request.param == "memory":
        yield MemoryVectorStore()
    else:
        async with _postgres_schema() as (dsn, schema):
            store = PgvectorStore(connection_string=dsn, schema=schema)
            try:
                yield store
            finally:
                await store.close()


def test_vector_store_registry_is_scoped():
    first = AIVectorStore(BondRegistry())
    second = AIVectorStore(BondRegistry())
    assert first.get_provider() is None
    with pytest.raises(LookupError, match="No provider bonded"):
        first.require_provider()
    provider = MemoryVectorStore()
    first.set_provider(provider)
    assert first.has_provider() and first.require_provider() is provider
    assert second.get_provider() is None
    second.bonds.bond("ai-vector-store", object())
    with pytest.raises(TypeError, match="AIVectorStoreProvider"):
        second.require_provider()


async def test_shared_collection_crud_ranking_and_atomic_upsert(vector_store):
    store = vector_store
    params = {"name": "documents", "dimension": 2}
    await asyncio.gather(
        store.create_collection(params), store.create_collection(params)
    )
    await store.create_collection({"name": "archive", "dimension": 2})
    assert await store.list_collections() == ["archive", "documents"]
    with pytest.raises(ValueError, match="dimension"):
        await store.create_collection({**params, "dimension": 3})

    data = [1, 0]
    metadata = {"category": {"name": "docs"}}
    await store.upsert(
        {
            "collection": "documents",
            "records": [
                {
                    "id": "a",
                    "embedding": data,
                    "metadata": metadata,
                    "content": "Original",
                },
                {"id": "b", "embedding": [0, 1]},
                {"id": "c", "embedding": [-1, 0]},
            ],
        }
    )
    data[0] = 7
    metadata["category"]["name"] = "edited"
    query = {"collection": "documents", "embedding": [1, 0]}
    matches = await store.query(query)
    assert [match["record"]["id"] for match in matches] == ["a", "b", "c"]
    assert [match["score"] for match in matches] == pytest.approx(
        [1, 0.5, 0] if store.name == "memory" else [1, 0, -1]
    )
    assert await store.query({**query, "minScore": 0.75}) == matches[:1]
    assert await store.query({**query, "topK": 2}) == matches[:2]
    original = {
        "id": "a",
        "embedding": [1, 0],
        "metadata": {"category": {"name": "docs"}},
        "content": "Original",
    }
    fetch = {"collection": "documents", "ids": ["a", "absent"]}
    assert await store.fetch(fetch) == [original]
    returned = await store.fetch(fetch)
    returned[0]["metadata"]["category"]["name"] = "edited after fetch"
    assert (await store.fetch(fetch)) == [original]

    for invalid in ([1], [float("nan"), 0]):
        with pytest.raises(ValueError):
            await store.upsert(
                {
                    "collection": "documents",
                    "records": [
                        {"id": "a", "embedding": [0, 1], "content": "replacement"},
                        {"id": "broken", "embedding": invalid},
                    ],
                }
            )
        assert await store.fetch(fetch) == [original]
    await store.upsert(
        {"collection": "documents", "records": [{"id": "a", "embedding": [0, 1]}]}
    )
    assert await store.fetch(fetch) == [{"id": "a", "embedding": [0, 1]}]

    await store.delete(fetch)
    await store.delete(fetch)
    assert await store.fetch(fetch) == []
    await store.delete_collection("documents")
    await store.delete_collection("documents")
    assert await store.list_collections() == ["archive"]
    assert await store.fetch(fetch) == []
    with pytest.raises(LookupError):
        await store.query(query)


async def test_shared_filter_types_and_distance_metrics(vector_store):
    store = vector_store
    vectors = [
        {
            "id": "num",
            "embedding": [2, 0],
            "metadata": {"rank": 1, "team-name": "alpha"},
        },
        {
            "id": "text",
            "embedding": [1, 0],
            "metadata": {"rank": "1", "team-name": "alpha"},
        },
        {
            "id": "bool",
            "embedding": [0, 1],
            "metadata": {"rank": True, "team-name": "beta"},
        },
        {"id": "missing", "embedding": [0, 0]},
    ]
    for metric in ("euclidean", "inner_product"):
        await store.create_collection(
            {"name": metric, "dimension": 2, "metric": metric}
        )
        await store.upsert({"collection": metric, "records": vectors[:2]})
        scored = await store.query({"collection": metric, "embedding": [1, 0]})
        assert [item["score"] for item in scored] == (
            [1, 0.5] if metric == "euclidean" else [2, 1]
        )

    await store.upsert({"collection": "euclidean", "records": vectors[2:]})

    async def ids(*filters):
        results = await store.query(
            {"collection": "euclidean", "embedding": [1, 0], "filter": filters}
        )
        return {item["record"]["id"] for item in results}

    assert await ids({"field": "rank", "operator": "eq", "value": True}) == {"bool"}
    assert await ids({"field": "rank", "operator": "ne", "value": 1}) == {
        "text",
        "bool",
    }
    assert await ids({"field": "rank", "operator": "in", "value": [1, "1"]}) == {
        "num",
        "text",
    }
    assert await ids({"field": "rank", "operator": "in", "value": []}) == set()
    for operator, value, expected in (
        ("gt", 0, {"num"}),
        ("gte", 1, {"num"}),
        ("lt", 1, set()),
        ("lte", 1, {"num"}),
    ):
        assert (
            await ids({"field": "rank", "operator": operator, "value": value})
            == expected
        )
    assert await ids(
        {"field": "team-name", "operator": "eq", "value": "alpha"},
        {"field": "rank", "operator": "gte", "value": 1},
    ) == {"num"}


async def test_pgvector_persists_across_instances_and_collection_conflicts(
    postgres_vectors,
):
    dsn, schema = postgres_vectors
    first = PgvectorStore(connection_string=dsn, schema=schema)
    second = PgvectorStore(connection_string=dsn, schema=schema)
    collection = {"name": "shared", "dimension": 2}
    try:
        await asyncio.gather(
            first.create_collection(collection), second.create_collection(collection)
        )
        await first.upsert(
            {"collection": "shared", "records": [{"id": "saved", "embedding": [1, 2]}]}
        )
        await first.close()
        assert await second.fetch({"collection": "shared", "ids": ["saved"]}) == [
            {"id": "saved", "embedding": [1, 2]}
        ]

        await second.create_collection({"name": "dash-name", "dimension": 2})
        with pytest.raises(asyncpg.DuplicateTableError):
            await second.create_collection({"name": "dash_name", "dimension": 2})
        await second.delete_collection("dash_name")
        assert await second.list_collections() == ["dash-name", "shared"]
    finally:
        await first.close()
        await second.close()


async def test_pgvector_shares_live_tables_with_original_provider(postgres_vectors, run_original_provider):
    node_fixture = os.getenv("MOLECULE_TEST_VECTOR_JS_DIR")
    if not node_fixture:
        pytest.skip("The pinned Node pgvector fixture is required")
    dsn, schema = postgres_vectors
    settings = {"connectionString": dsn, "schema": schema}
    java_script = """
        const store = provider.createProvider(data.settings);
        try {
          if (data.create) {
            await store.createCollection({name:'docs',dimension:2,metric:'euclidean'});
            await store.upsert({collection:'docs',records:[{id:'node',embedding:[1,0],
              metadata:{rank:10,tags:{note:'original'}},content:'Node'}]});
            console.log(JSON.stringify(await store.listCollections()));
          } else {
            const filters = [{field:'rank',operator:'gte',value:20},{field:'kind',operator:'in',value:['article','note']}];
            const result = await store.query({collection:'docs',embedding:[0,1],filter:filters});
            const records = await store.fetch({collection:'docs',ids:['node','python','absent']});
            await store.delete({collection:'docs',ids:['node']});
            console.log(JSON.stringify({result, records:records.sort((a,b)=>a.id.localeCompare(b.id))}));
          }
        } finally { await store.destroy(); }
        """
    native = PgvectorStore(connection_string=dsn, schema=schema)
    try:
        assert await run_original_provider(
            "bonds/ai-vector-store/pgvector", java_script, {"settings": settings, "create": True},
            fixtures=(node_fixture,),
        ) == ["docs"]
        original_row = {"id": "node", "embedding": [1, 0],
                        "metadata": {"rank": 10, "tags": {"note": "original"}}, "content": "Node"}
        assert await native.fetch({"collection": "docs", "ids": ["node"]}) == [original_row]
        row = {"id": "python", "embedding": [0, 1],
               "metadata": {"rank": 20, "kind": "article"}, "content": "Python"}
        await native.upsert({"collection": "docs", "records": [row]})
        result = await run_original_provider(
            "bonds/ai-vector-store/pgvector", java_script, {"settings": settings, "create": False},
            fixtures=(node_fixture,),
        )
        assert result == {"result": [{"record": row, "score": 1}], "records": [original_row, row]}
        assert await native.fetch({"collection": "docs", "ids": ["node"]}) == []
        await native.delete_collection("docs")
        assert await native.list_collections() == []
    finally:
        await native.close()


async def test_memory_store_matches_original_typescript():
    root = Path(__file__).resolve().parents[2]
    source = root / "packages/api/bonds/ai-vector-store/memory/src/provider.ts"
    rows = [
        {
            "id": "first",
            "embedding": [1, 0],
            "metadata": {"type": "article", "rank": 2},
        },
        {
            "id": "second",
            "embedding": [0, 1],
            "metadata": {"type": "article", "rank": 1},
        },
        {
            "id": "other",
            "embedding": [-1, 0],
            "metadata": {"type": "notice", "rank": 2},
        },
        {"id": "zero", "embedding": [0, 0]},
    ]
    queries = [
        {"embedding": [1, 0]},
        {"embedding": [0, 0], "topK": 3},
        {
            "embedding": [0, 1],
            "filter": [
                {"field": "type", "operator": "ne", "value": "notice"},
                {"field": "rank", "operator": "gte", "value": 1},
            ],
            "minScore": 0.5,
        },
    ]
    script = """
      const { provider } = await import(process.argv[1]);
      const { rows, queries } = JSON.parse(process.argv[2]);
      const results = [];
      for (const metric of ['cosine', 'euclidean', 'inner_product']) {
        await provider.createCollection({ name: metric, dimension: 2, metric });
        await provider.upsert({ collection: metric, records: rows });
        for (const query of queries) results.push(await provider.query({ ...query, collection: metric }));
      }
      console.log(JSON.stringify(results));
    """
    executable = await asyncio.to_thread(
        subprocess.run,
        [
            "node",
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            script,
            source.as_uri(),
            json.dumps({"rows": rows, "queries": queries}),
        ],
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )
    reference = iter(json.loads(executable.stdout))
    store = MemoryVectorStore()
    for metric in ("cosine", "euclidean", "inner_product"):
        await store.create_collection(
            {"name": metric, "dimension": 2, "metric": metric}
        )
        await store.upsert({"collection": metric, "records": rows})
        for query in queries:
            expected = next(reference)
            actual = await store.query({**query, "collection": metric})
            assert [entry["record"] for entry in actual] == [
                entry["record"] for entry in expected
            ]
            assert [entry["score"] for entry in actual] == pytest.approx(
                [entry["score"] for entry in expected]
            )
