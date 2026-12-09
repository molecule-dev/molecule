"""PostgreSQL vector collections with transactional HNSW indexes."""

import asyncio
import json
import os
import re
from collections.abc import AsyncIterator, Mapping, Sequence
from contextlib import asynccontextmanager
from math import floor, isfinite
from typing import cast

from molecule_api.ai_vector_store import (
    CreateCollectionParams,
    DistanceMetric,
    MetadataFilter,
    VectorDeleteParams,
    VectorFetchParams,
    VectorQueryParams,
    VectorRecord,
    VectorSearchResult,
    VectorUpsertParams,
    validate_dimension,
    validate_embedding,
)
from molecule_api.bonds.postgresql import PostgreSQLPool
from molecule_api.database import identifier

_DISTANCE = {
    "cosine": ("<=>", "vector_cosine_ops"),
    "euclidean": ("<->", "vector_l2_ops"),
    "inner_product": ("<#>", "vector_ip_ops"),
}
_ORDERS = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}
_COLLECTION = re.compile(r"[^A-Za-z0-9_]")


def clamp_top_k(value: object) -> int:
    if not isinstance(value, (int, float, str)):
        return 10
    try:
        size = float(value)
    except (ValueError, OverflowError):
        return 10
    return min(floor(size), 10_000) if isfinite(size) and size >= 1 else 10


def _embedding(embedding: Sequence[float], dimension: int) -> str:
    validate_embedding(embedding, dimension)
    if any(abs(value) > 3.4028234663852886e38 for value in embedding):
        raise ValueError("A vector component exceeds PostgreSQL single-precision range")
    return json.dumps(list(embedding), allow_nan=False, separators=(",", ":"))


def _record(row: Mapping[str, object]) -> VectorRecord:
    embedding = json.loads(str(row["embedding"]))
    if not isinstance(embedding, list):
        raise TypeError("PostgreSQL returned a non-dense vector")
    result: VectorRecord = {"id": str(row["id"]), "embedding": embedding}
    if isinstance(metadata := row.get("metadata"), Mapping):
        result["metadata"] = metadata
    if isinstance(content := row.get("content"), str):
        result["content"] = content
    return result


def _filters(filters: Sequence[MetadataFilter], values: list[object]) -> str:
    clauses = []
    for rule in filters:
        operation, raw = rule["operator"], rule["value"]
        values.append(rule["field"])
        field = f"(metadata -> ${len(values)}::text)"
        if operation == "in":
            if not isinstance(raw, Sequence) or isinstance(raw, str):
                raise ValueError("A vector membership filter requires a sequence")
            values.append(list(raw))
            clauses.append(f"{field} = ANY(${len(values)}::jsonb[])")
        elif operation in ("eq", "ne"):
            values.append(raw)
            symbol = "=" if operation == "eq" else "<>"
            clauses.append(f"{field} {symbol} ${len(values)}::jsonb")
        else:
            if operation not in _ORDERS or type(raw) not in (int, float):
                raise ValueError("A vector comparison filter requires a number")
            values.append(raw)
            clauses.append(
                f"CASE WHEN jsonb_typeof({field}) = 'number' "
                f"THEN ({field} #>> '{{}}')::numeric {_ORDERS[operation]} ${len(values)}::numeric ELSE FALSE END"
            )
    return " WHERE " + " AND ".join(clauses) if clauses else ""


def _similarity(distance: float, metric: DistanceMetric) -> float:
    if metric == "cosine":
        return 1 - distance
    if metric == "euclidean":
        return 1 / (1 + distance)
    return -distance


class PgvectorStore:
    name = "pgvector"

    def __init__(
        self,
        *,
        connection_string: str | None = None,
        schema: str = "public",
        table_prefix: str = "mol_vectors_",
        default_metric: DistanceMetric = "cosine",
        pool_size: int = 5,
    ) -> None:
        dsn = (
            connection_string
            or os.getenv("PGVECTOR_DATABASE_URL")
            or os.getenv("DATABASE_URL")
        )
        self._database = PostgreSQLPool(dsn, max_size=pool_size)
        self._schema = identifier(schema)
        self._prefix = table_prefix
        self._registry = self._qualified(table_prefix + "collections")
        self._default_metric = default_metric
        self._ready = False
        self._initializing = asyncio.Lock()

    def _qualified(self, table: str) -> str:
        if len(table.encode()) > 63:
            raise ValueError("Vector table names must be at most 63 bytes")
        return f"{self._schema}.{identifier(table)}"

    def _table(self, name: str) -> str:
        table = self._qualified(self._prefix + _COLLECTION.sub("_", name))
        if not name or table == self._registry:
            raise ValueError(
                "Choose a nonempty vector collection name distinct from the registry"
            )
        return table

    async def _initialize(self) -> None:
        async with self._initializing:
            if self._ready:
                return
            await self._database.open()
            async with self._database.transaction():
                await self._database.query(
                    "SELECT pg_advisory_xact_lock(hashtext($1))",
                    ["molecule.pgvector.setup"],
                )
                await self._database.query("CREATE EXTENSION IF NOT EXISTS vector")
                await self._database.query(f"""
                    CREATE TABLE IF NOT EXISTS {self._registry} (
                      name TEXT PRIMARY KEY,
                      dimension INTEGER NOT NULL,
                      metric TEXT NOT NULL DEFAULT 'cosine',
                      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                    )
                """)
            self._ready = True

    @asynccontextmanager
    async def _collection(
        self, name: str, *, write: bool = False
    ) -> AsyncIterator[tuple[str, Mapping[str, object] | None]]:
        await self._initialize()
        table = self._table(name)
        lock = "pg_advisory_xact_lock" if write else "pg_advisory_xact_lock_shared"
        async with self._database.transaction():
            await self._database.query(f"SELECT {lock}(hashtext($1))", [table])
            meta = await self._database.query(
                f"SELECT dimension, metric FROM {self._registry} WHERE name = $1",
                [name],
            )
            yield table, meta.rows[0] if meta.rows else None

    async def close(self) -> None:
        async with self._initializing:
            await self._database.close()
            self._ready = False

    async def create_collection(self, params: CreateCollectionParams) -> None:
        name, dimension = params["name"], params["dimension"]
        validate_dimension(dimension)
        if dimension > 2000:
            raise ValueError("pgvector HNSW collections allow up to 2000 dimensions")
        metric = params.get("metric", self._default_metric)
        _, operator_class = _DISTANCE[metric]
        async with self._collection(name, write=True) as (table, existing):
            if existing is not None:
                if existing["dimension"] != dimension:
                    raise ValueError(
                        f"Vector collection {name!r} already exists with dimension {existing['dimension']}"
                    )
                return
            await self._database.query(
                f"INSERT INTO {self._registry} (name, dimension, metric) VALUES ($1, $2, $3)",
                [name, dimension, metric],
            )
            await self._database.query(f"""
                CREATE TABLE {table} (
                  id TEXT PRIMARY KEY, embedding vector({dimension}) NOT NULL,
                  metadata JSONB, content TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            """)
            await self._database.query(
                f"CREATE INDEX ON {table} USING hnsw (embedding {operator_class})"
            )
            await self._database.query(
                f"CREATE INDEX ON {table} USING gin (metadata jsonb_path_ops)"
            )

    async def delete_collection(self, name: str) -> None:
        async with self._collection(name, write=True) as (table, existing):
            if existing is not None:
                await self._database.query(f"DROP TABLE {table}")
                await self._database.query(
                    f"DELETE FROM {self._registry} WHERE name = $1", [name]
                )

    async def list_collections(self) -> list[str]:
        await self._initialize()
        result = await self._database.query(
            f"SELECT name FROM {self._registry} ORDER BY name"
        )
        return [str(row["name"]) for row in result.rows]

    async def upsert(self, params: VectorUpsertParams) -> None:
        if not params["records"]:
            return
        name = params["collection"]
        async with self._collection(name, write=True) as (table, existing):
            if existing is None:
                raise LookupError(f"Vector collection {name!r} does not exist")
            dimension = cast(int, existing["dimension"])
            for record in params["records"]:
                await self._database.query(
                    f"""
                    INSERT INTO {table} (id, embedding, metadata, content, updated_at)
                    VALUES ($1, $2::text::vector, $3, $4, now())
                    ON CONFLICT (id) DO UPDATE SET embedding = EXCLUDED.embedding,
                    metadata = EXCLUDED.metadata, content = EXCLUDED.content, updated_at = now()
                """,
                    [
                        record["id"],
                        _embedding(record["embedding"], dimension),
                        dict(record["metadata"]) if "metadata" in record else None,
                        record.get("content"),
                    ],
                )

    async def query(self, params: VectorQueryParams) -> list[VectorSearchResult]:
        name = params["collection"]
        async with self._collection(name) as (table, existing):
            if existing is None:
                raise LookupError(f"Vector collection {name!r} does not exist")
            dimension, metric = (
                cast(int, existing["dimension"]),
                cast(DistanceMetric, existing["metric"]),
            )
            operator = _DISTANCE[metric][0]
            values: list[object] = [_embedding(params["embedding"], dimension)]
            where = _filters(params.get("filter", ()), values)
            values.append(clamp_top_k(params.get("topK")))
            result = await self._database.query(
                f"""
                SELECT id, embedding::text AS embedding, metadata, content, embedding {operator} ($1::text::vector) AS distance
                FROM {table}{where} ORDER BY embedding {operator} ($1::text::vector) LIMIT ${len(values)}
            """,
                values,
            )
        output = []
        minimum = params.get("minScore", float("-inf"))
        for row in result.rows:
            distance = cast(float, row["distance"])
            if isfinite(distance):
                score = _similarity(distance, metric)
                if score >= minimum:
                    row_result: VectorSearchResult = {
                        "record": _record(row),
                        "score": score,
                    }
                    output.append(row_result)
        return output

    async def fetch(self, params: VectorFetchParams) -> list[VectorRecord]:
        if not params["ids"]:
            return []
        async with self._collection(params["collection"]) as (table, existing):
            if existing is None:
                return []
            rows = await self._database.query(
                f"SELECT id, embedding::text AS embedding, metadata, content FROM {table} WHERE id = ANY($1::text[])",
                [list(params["ids"])],
            )
        return [_record(row) for row in rows.rows]

    async def delete(self, params: VectorDeleteParams) -> None:
        if not params["ids"]:
            return
        async with self._collection(params["collection"], write=True) as (
            table,
            existing,
        ):
            if existing is not None:
                await self._database.query(
                    f"DELETE FROM {table} WHERE id = ANY($1::text[])",
                    [list(params["ids"])],
                )
