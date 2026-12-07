"""Chroma v2 vector collections with server-side HNSW search and filters."""

import os
from collections.abc import Mapping
from math import isfinite
from typing import cast
from urllib.parse import quote

from molecule_api.ai_vector_store import (
    CreateCollectionParams,
    DistanceMetric,
    VectorDeleteParams,
    VectorFetchParams,
    VectorQueryParams,
    VectorRecord,
    VectorSearchResult,
    VectorUpsertParams,
    validate_dimension,
    validate_embedding,
)
from molecule_api.bonds.vector_wire import (
    CONTENT_FIELD,
    VectorEndpoint,
    VectorStoreError,
    list_fields,
    number,
    object_fields,
    vector_filter,
    vector_record,
)
from molecule_api.secrets import SecretDefinition

_CHROMA_METRICS: dict[DistanceMetric, str] = {
    "cosine": "cosine",
    "euclidean": "l2",
    "inner_product": "ip",
}
_DIMENSION = "_mol_dimension"
_METRIC = "_mol_metric"
_INCLUDE = ("embeddings", "metadatas")


def _similarity(distance: float, metric: DistanceMetric) -> float:
    if metric == "cosine":
        return 1 - distance
    if metric == "euclidean":
        return 1 / (1 + distance)
    return -distance


class ChromaVectorStore:
    name = "chroma"
    secret_definitions = (
        SecretDefinition("CHROMA_API_KEY", "Chroma API key.", required=False),
    )

    def __init__(
        self,
        *,
        base_url: str | None = None,
        host: str = "localhost",
        port: int = 8000,
        ssl: bool = False,
        api_key: str | None = None,
        tenant: str | None = None,
        database: str | None = None,
        collection_prefix: str = "mol_",
        default_metric: DistanceMetric = "cosine",
        timeout: float = 30,
    ) -> None:
        protocol = "https" if ssl else "http"
        base = (
            base_url or os.getenv("CHROMA_BASE_URL") or f"{protocol}://{host}:{port}"
        ).rstrip("/")
        tenant_name = tenant or os.getenv("CHROMA_TENANT") or "default_tenant"
        database_name = database or os.getenv("CHROMA_DATABASE") or "default_database"
        if not base.endswith("/api/v2"):
            base += "/api/v2"
        self._collections = f"{base}/tenants/{quote(tenant_name, safe='')}/databases/{quote(database_name, safe='')}/collections"
        self._prefix = collection_prefix
        self._default_metric = default_metric
        key = api_key if api_key is not None else os.getenv("CHROMA_API_KEY")
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        self._endpoint = VectorEndpoint("Chroma", headers, timeout)

    async def close(self) -> None:
        await self._endpoint.close()

    def _named(self, name: str) -> str:
        return f"{self._collections}/{quote(self._prefix + name, safe='')}"

    async def _collection(self, name: str) -> tuple[str, int | None, DistanceMetric]:
        data = object_fields(await self._endpoint.call("GET", self._named(name)))
        collection_id = data.get("id")
        if not isinstance(collection_id, str) or not collection_id:
            raise VectorStoreError("Chroma collection response omitted its ID")
        metadata = object_fields(data.get("metadata"))
        dimension = metadata.get(_DIMENSION, data.get("dimension"))
        metric = metadata.get(_METRIC)
        return (
            f"{self._collections}/{quote(collection_id, safe='')}",
            dimension if type(dimension) is int and dimension > 0 else None,
            cast(DistanceMetric, metric)
            if isinstance(metric, str) and metric in _CHROMA_METRICS
            else self._default_metric,
        )

    async def create_collection(self, params: CreateCollectionParams) -> None:
        dimension = params["dimension"]
        validate_dimension(dimension)
        metric = params.get("metric", self._default_metric)
        await self._endpoint.call(
            "POST",
            self._collections,
            {
                "name": self._prefix + params["name"],
                "metadata": {
                    _DIMENSION: dimension,
                    _METRIC: metric,
                    "hnsw:space": _CHROMA_METRICS[metric],
                },
            },
        )

    async def delete_collection(self, name: str) -> None:
        await self._endpoint.call("DELETE", self._named(name))

    async def list_collections(self) -> list[str]:
        names = []
        page_size, offset = 100, 0
        while True:
            items = list_fields(
                await self._endpoint.call(
                    "GET", f"{self._collections}?limit={page_size}&offset={offset}"
                )
            )
            for item in items:
                name = object_fields(item).get("name")
                if isinstance(name, str) and name.startswith(self._prefix):
                    names.append(name[len(self._prefix) :])
            if len(items) < page_size:
                return sorted(names)
            offset += len(items)

    async def upsert(self, params: VectorUpsertParams) -> None:
        records = params["records"]
        if not records:
            return
        endpoint, dimension, _ = await self._collection(params["collection"])
        metadata = []
        for item in records:
            if dimension is not None:
                validate_embedding(item["embedding"], dimension)
            fields = {
                key: value
                for key, value in item.get("metadata", {}).items()
                if type(value) in (str, int, float, bool)
            }
            if "content" in item:
                fields[CONTENT_FIELD] = item["content"]
            metadata.append(fields or None)
        await self._endpoint.call(
            "POST",
            endpoint + "/upsert",
            {
                "ids": [item["id"] for item in records],
                "embeddings": [list(item["embedding"]) for item in records],
                "metadatas": metadata,
            },
        )

    async def query(self, params: VectorQueryParams) -> list[VectorSearchResult]:
        endpoint, dimension, metric = await self._collection(params["collection"])
        if dimension is not None:
            validate_embedding(params["embedding"], dimension)
        payload: dict[str, object] = {
            "query_embeddings": [list(params["embedding"])],
            "n_results": params.get("topK", 10),
            "include": [*_INCLUDE, "distances"],
        }
        if rules := params.get("filter"):
            payload["where"] = vector_filter(rules)
        data = object_fields(
            await self._endpoint.call("POST", endpoint + "/query", payload)
        )
        result = {}
        for field in ("ids", "embeddings", "metadatas", "distances"):
            groups = list_fields(data.get(field))
            result[field] = list_fields(groups[0]) if groups else []
        scores = result["distances"]
        matches = []
        for index, item in enumerate(self._records(result)):
            distance = number(scores[index]) if index < len(scores) else None
            if distance is not None and isfinite(distance):
                score = _similarity(distance, metric)
                if score >= params.get("minScore", float("-inf")):
                    matches.append(VectorSearchResult(record=item, score=score))
        return matches

    @staticmethod
    def _records(data: Mapping[str, object]) -> list[VectorRecord]:
        ids, embeddings, metadata = (
            list_fields(data.get(key)) for key in ("ids", "embeddings", "metadatas")
        )
        records = []
        for index, item in enumerate(ids):
            if not isinstance(item, str):
                raise VectorStoreError("Chroma returned an invalid vector ID")
            records.append(
                vector_record(
                    item,
                    embeddings[index] if index < len(embeddings) else None,
                    metadata[index] if index < len(metadata) else None,
                )
            )
        return records

    async def fetch(self, params: VectorFetchParams) -> list[VectorRecord]:
        if not params["ids"]:
            return []
        endpoint, _, _ = await self._collection(params["collection"])
        data = await self._endpoint.call(
            "POST", endpoint + "/get", {"ids": list(params["ids"]), "include": _INCLUDE}
        )
        return self._records(object_fields(data))

    async def delete(self, params: VectorDeleteParams) -> None:
        if params["ids"]:
            endpoint, _, _ = await self._collection(params["collection"])
            await self._endpoint.call(
                "POST", endpoint + "/delete", {"ids": list(params["ids"])}
            )
