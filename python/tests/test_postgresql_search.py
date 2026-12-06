"""Verify native PostgreSQL full-text operations against a live database."""

import asyncio

import pytest

from molecule_api.bonds.postgresql_search import PostgreSQLSearch


@pytest.mark.parametrize("resource_database", ["postgresql"], indirect=True)
async def test_postgresql_full_text_search_contract(resource_database):
    db = resource_database
    provider = PostgreSQLSearch(db, table_prefix="molecule_")
    await db.open()
    try:
        # A pre-existing upstream index gains its highlight content column.
        await db.query(
            'CREATE TABLE "molecule_products" (id TEXT PRIMARY KEY, document JSONB NOT NULL, search_vector TSVECTOR)'
        )
        schema = {"fields": {"price": "number", "title": "text"}}
        await asyncio.gather(
            *(provider.create_index("products", schema) for _ in range(3))
        )
        documents = [
            {
                "id": "lamp",
                "document": {
                    "id": "123",
                    "title": "<img> Desk lamp",
                    "product-type": "Lighting",
                    "price": 10,
                },
            },
            {
                "id": "shade",
                "document": {
                    "title": "Desk lampshade",
                    "product-type": "Lighting",
                    "price": 2,
                },
            },
            {
                "id": "chair",
                "document": {
                    "title": "Chair",
                    "tags": ["office"],
                    "product-type": "Furniture",
                    "price": 20,
                },
            },
        ]
        assert await provider.bulk_index("products", documents) == {
            "indexed": 3,
            "failed": 0,
            "errors": {},
        }
        query = await provider.search(
            "products",
            {
                "text": "desk lamp",
                "filters": {"product-type": "Lighting"},
                "sort": [{"field": "price", "direction": "asc"}],
                "facets": ["product-type"],
                "highlight": True,
            },
        )
        assert [hit["id"] for hit in query["hits"]] == ["shade", "lamp"]
        assert query["facets"] == {"product-type": [{"value": "Lighting", "count": 2}]}
        [highlight] = query["hits"][1]["highlights"]["_content"]
        assert "<em>Desk</em> <em>lamp</em>" in highlight
        assert "<img>" not in highlight
        browse = await provider.search(
            "products", {"text": "   ", "page": 2, "perPage": 1}
        )
        assert browse["total"] == 3 and browse["hits"][0]["id"] == "lamp"
        assert (await provider.search("products", {"text": "offi"}))["hits"][0][
            "id"
        ] == "chair"
        for text in ("!", "''", "(", "x:y", r"\ & | !", "'quote'"):
            assert (await provider.search("products", {"text": text}))["total"] == 0
        assert await provider.suggest("products", " ") == []
        labels = await provider.suggest("products", "lam")
        assert {suggestion["text"] for suggestion in labels} == {
            "<img> Desk lamp",
            "Desk lampshade",
        }

        # A failed batch still writes each valid document and reports failures by ID.
        mixed = await provider.bulk_index(
            "products",
            [
                {"id": "bad", "document": {"price": float("nan")}},
                {"id": "clock", "document": {"title": "Clock", "price": 8}},
            ],
        )
        assert mixed["indexed"] == mixed["failed"] == 1 and set(mixed["errors"]) == {
            "bad"
        }
        assert await provider.get_document("products", "clock") == {
            "title": "Clock",
            "price": 8,
        }
        await provider.delete("products", "lamp")
        assert await provider.get_document("products", "lamp") is None
        await provider.delete_index("products")
        await provider.create_index("products")
        assert (await provider.search("products", {"text": ""}))["total"] == 0
    finally:
        await db.close()
