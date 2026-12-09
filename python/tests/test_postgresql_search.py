"""Verify native PostgreSQL full-text operations against a live database."""

import asyncio
import json
import os
import subprocess
from pathlib import Path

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



@pytest.mark.parametrize("resource_database", ["postgresql"], indirect=True)
async def test_original_postgresql_search_provider_shares_live_index(resource_database):
    dependencies = os.getenv("MOLECULE_TEST_POSTGRES_SEARCH_JS_DIR")
    if not dependencies:
        pytest.skip("The pinned Node PostgreSQL client is required")
    db = resource_database
    provider = PostgreSQLSearch(db, table_prefix="shared_")
    schema = {"fields": {"title": "text", "price": "number"}}
    query = {
        "text": "desk lamp", "highlight": True,
        "filters": {"category-type": "Lighting"},
        "sort": [{"field": "price", "direction": "asc"}],
        "facets": ["category-type"],
    }
    documents = [
        {"id": "lamp", "document": {
            "title": "<sample> Desk lamp & light", "category-type": "Lighting", "price": 10,
        }},
        {"id": "shade", "document": {
            "title": "Desk lampshade", "category-type": "Lighting", "price": 2,
        }},
    ]
    script = """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { resolve } from 'node:path';
        import { pathToFileURL } from 'node:url';
        const { dsn, dependencies, schema, query } = JSON.parse(readFileSync(0, 'utf8'));
        const root = pathToFileURL(process.cwd() + '/');
        const packages = {
          '@molecule/api-bond': 'infrastructure/bond',
          '@molecule/api-database': 'core/database',
          '@molecule/api-analytics': 'core/analytics',
          '@molecule/api-i18n': 'core/i18n',
        };
        registerHooks({
          resolve(name, context, next) {
            if (name === 'pg') return next(name, {
              ...context, parentURL: pathToFileURL(resolve(dependencies, 'package.json')).href,
            });
            if (Object.hasOwn(packages, name)) {
              return next(new URL('packages/api/' + packages[name] + '/src/index.ts', root).href, context);
            }
            if (name.startsWith('.') && name.endsWith('.js') &&
                context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
            return next(name, context);
          },
        });
        const { Pool } = await import('pg');
        const { setPool } = await import('@molecule/api-database');
        const { wrapPool } = await import('./packages/api/bonds/database/postgresql/src/pool.ts');
        const { createProvider } = await import('./packages/api/bonds/search/postgres/src/provider.ts');
        const connection = new URL(dsn);
        const schemaName = connection.searchParams.get('search_path');
        if (!/^test_[0-9a-f]+$/.test(schemaName)) throw new Error('Expected an isolated test schema');
        connection.searchParams.delete('search_path');
        connection.searchParams.set('options', '-c search_path=' + schemaName);
        const driver = new Pool({connectionString: connection.href, connectionTimeoutMillis: 4000});
        const pool = wrapPool(driver);
        setPool(pool);
        const provider = createProvider({tablePrefix: 'shared_'});
        let stage = 'create';
        try {
          await Promise.all(Array.from({length: 3}, () => provider.createIndex('concurrent', schema)));
          await provider.createIndex('items', schema);
          stage = 'search';
          const search = await provider.search('items', query);
          const browse = await provider.search('items', {text: '   ', page: 2, perPage: 1});
          const suggest = await provider.suggest('items', 'lam');
          const missing = await provider.getDocument('items', 'absent');
          stage = 'write';
          await provider.index('items', 'node', {title: 'Node washer', price: 7});
          await provider.delete('items', 'lamp');
          const legacy = createProvider({tablePrefix: '21Legacy_'});
          await legacy.createIndex('items');
          await legacy.deleteIndex('items');
          const relation = await driver.query('SELECT to_regclass($1) AS relation', ['"21Legacy_items"']);
          if (relation.rows[0].relation !== null) throw new Error('Legacy index was not deleted');
          console.log(JSON.stringify({search, browse, suggest, missing}));
        } catch (error) {
          console.error(JSON.stringify([stage, error?.code ?? null]));
          process.exitCode = 1;
        } finally {
          await driver.end();
        }
    """
    await db.open()
    try:
        await provider.create_index("items", schema)
        assert (await provider.bulk_index("items", documents))["indexed"] == 2
        native = {
            "search": await provider.search("items", query),
            "browse": await provider.search("items", {"text": "   ", "page": 2, "perPage": 1}),
            "suggest": await provider.suggest("items", "lam"),
            "missing": await provider.get_document("items", "absent"),
        }
        run = await asyncio.to_thread(
            subprocess.run,
            ["node", "--input-type=module", "-e", script],
            cwd=Path(__file__).resolve().parents[2],
            input=json.dumps({
                "dsn": db._dsn, "dependencies": dependencies,
                "schema": schema, "query": query,
            }),
            capture_output=True,
            text=True,
            timeout=20,
        )
        if run.returncode:
            diagnostic = None
            try:
                stage, code = json.loads(run.stderr.splitlines()[-1])
                if stage in ("create", "search", "write"):
                    diagnostic = stage
                    if isinstance(code, str) and len(code) == 5 and code.isalnum():
                        diagnostic = (stage, code)
            except (IndexError, TypeError, ValueError):
                pass
            pytest.fail(f"Original PostgreSQL search failed ({run.returncode}, {diagnostic})")
        original = json.loads(run.stdout)
        for result in (native, original):
            for key in ("search", "browse"):
                assert result[key].pop("processingTimeMs") >= 0
                for hit in result[key]["hits"]:
                    hit["score"] = round(hit["score"], 6)
            for suggestion in result["suggest"]:
                suggestion["score"] = round(suggestion["score"], 6)
            result["suggest"].sort(key=lambda hit: hit["text"])
        assert original == native
        assert await provider.get_document("items", "lamp") is None
        assert await provider.get_document("items", "node") == {
            "title": "Node washer", "price": 7,
        }
    finally:
        await db.close()
