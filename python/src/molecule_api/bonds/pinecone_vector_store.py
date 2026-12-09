"""Pinecone serverless collections over the stable control and data APIs."""

import asyncio
import os
from collections.abc import Mapping
from math import isfinite
from typing import Literal
from urllib.parse import quote, urlencode

import httpx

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

_CONTROL = "https://api.pinecone.io"
_API_VERSION = "2026-04"
_UPLOAD_BATCH_SIZE = 100


class PineconeVectorStore:
    name = "pinecone"
    secret_definitions = (SecretDefinition("PINECONE_API_KEY", "Pinecone API key."),)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        data_url: str | None = None,
        cloud: Literal["aws", "gcp", "azure"] = "aws",
        region: str = "us-east-1",
        index_prefix: str = "mol-",
        default_metric: DistanceMetric = "cosine",
        wait_until_ready: bool = True,
        timeout: float = 30,
        readiness_timeout: float = 300,
        readiness_interval: float = 1,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("PINECONE_API_KEY")
        self._base = (base_url or os.getenv("PINECONE_BASE_URL") or _CONTROL).rstrip(
            "/"
        )
        self._data = data_url or os.getenv("PINECONE_DATA_URL")
        self._cloud, self._region, self._prefix = cloud, region, index_prefix
        self._default_metric = default_metric
        self._wait = wait_until_ready
        self._readiness_timeout, self._readiness_interval = (
            readiness_timeout,
            readiness_interval,
        )
        self._endpoint = VectorEndpoint(
            "Pinecone",
            {"Api-Key": self._key or "", "X-Pinecone-API-Version": _API_VERSION},
            timeout,
        )

    async def close(self) -> None:
        await self._endpoint.close()

    async def _call(self, method: str, url: str, body: object = None) -> object:
        if not self._key:
            raise VectorStoreError(
                "Set PINECONE_API_KEY to use Pinecone vector storage"
            )
        return await self._endpoint.call(method, url, body)

    def _named(self, name: str) -> str:
        return self._base + "/indexes/" + quote(self._prefix + name, safe="")

    async def _describe(self, name: str) -> Mapping[str, object]:
        return object_fields(await self._call("GET", self._named(name)))

    def _data_origin(self, discovered: object) -> str:
        try:
            if self._data:
                endpoint = httpx.URL(self._data)
                if (
                    endpoint.scheme in {"http", "https"}
                    and endpoint.host
                    and not endpoint.userinfo
                    and not endpoint.query
                    and not endpoint.fragment
                ):
                    return str(endpoint).rstrip("/")
            elif isinstance(discovered, str) and discovered:
                endpoint = httpx.URL(
                    discovered if "://" in discovered else f"https://{discovered}"
                )
                control = httpx.URL(self._base)
                vendor_origin = (
                    endpoint.scheme == "https"
                    and endpoint.host.endswith(".pinecone.io")
                    and endpoint.port in (None, 443)
                )
                same_origin = (endpoint.scheme, endpoint.netloc) == (
                    control.scheme,
                    control.netloc,
                )
                if (
                    (vendor_origin or same_origin)
                    and not endpoint.userinfo
                    and not endpoint.query
                    and not endpoint.fragment
                    and endpoint.path == "/"
                ):
                    return str(endpoint).rstrip("/")
        except httpx.InvalidURL:
            pass
        raise VectorStoreError("Pinecone returned an invalid data endpoint")

    async def _index(self, collection: str) -> tuple[str, int, DistanceMetric]:
        data = await self._describe(collection)
        dimension = data.get("dimension")
        if type(dimension) is not int or dimension < 1:
            raise VectorStoreError("Pinecone index response omitted its dimension")
        metric: DistanceMetric
        match data.get("metric"):
            case "euclidean":
                metric = "euclidean"
            case "dotproduct":
                metric = "inner_product"
            case _:
                metric = "cosine"
        return self._data_origin(data.get("host")), dimension, metric

    async def create_collection(self, params: CreateCollectionParams) -> None:
        name, dimension = params["name"], params["dimension"]
        validate_dimension(dimension)
        metric = params.get("metric", self._default_metric)
        raw = await self._call(
            "POST",
            self._base + "/indexes",
            {
                "name": self._prefix + name,
                "dimension": dimension,
                "metric": "dotproduct" if metric == "inner_product" else metric,
                "spec": {"serverless": {"cloud": self._cloud, "region": self._region}},
            },
        )
        if self._wait:
            await self._wait_until_ready(name, object_fields(raw))

    async def _wait_until_ready(self, name: str, index: Mapping[str, object]) -> None:
        try:
            async with asyncio.timeout(self._readiness_timeout):
                while True:
                    status = object_fields(index.get("status"))
                    if status.get("ready") is True:
                        return
                    if status.get("state") in (
                        "Failed",
                        "Terminated",
                        "InitializationFailed",
                    ):
                        raise VectorStoreError("Pinecone index could not become ready")
                    await asyncio.sleep(self._readiness_interval)
                    try:
                        index = await self._describe(name)
                    except VectorStoreError as error:
                        if error.status != 404:
                            raise
        except TimeoutError:
            raise VectorStoreError("Timed out waiting for the Pinecone index") from None

    async def delete_collection(self, name: str) -> None:
        await self._call("DELETE", self._named(name))

    async def list_collections(self) -> list[str]:
        result = object_fields(await self._call("GET", self._base + "/indexes"))
        names = []
        for item in list_fields(result.get("indexes")):
            name = object_fields(item).get("name")
            if isinstance(name, str) and name.startswith(self._prefix):
                names.append(name[len(self._prefix) :])
        return sorted(names)

    async def upsert(self, params: VectorUpsertParams) -> None:
        if not params["records"]:
            return
        endpoint, dimension, _ = await self._index(params["collection"])
        records = []
        for item in params["records"]:
            validate_embedding(item["embedding"], dimension)
            metadata = dict(item.get("metadata", {}))
            if "content" in item:
                metadata[CONTENT_FIELD] = item["content"]
            records.append(
                {
                    "id": item["id"],
                    "values": list(item["embedding"]),
                    "metadata": metadata,
                }
            )
        for start in range(0, len(records), _UPLOAD_BATCH_SIZE):
            await self._call(
                "POST",
                endpoint + "/vectors/upsert",
                {"vectors": records[start : start + _UPLOAD_BATCH_SIZE]},
            )

    async def query(self, params: VectorQueryParams) -> list[VectorSearchResult]:
        endpoint, dimension, metric = await self._index(params["collection"])
        validate_embedding(params["embedding"], dimension)
        payload: dict[str, object] = {
            "vector": list(params["embedding"]),
            "topK": params.get("topK", 10),
            "includeMetadata": True,
            "includeValues": True,
        }
        if rules := params.get("filter"):
            payload["filter"] = vector_filter(rules)
        result = object_fields(await self._call("POST", endpoint + "/query", payload))
        matches = []
        for item in list_fields(result.get("matches")):
            row = object_fields(item)
            score = number(row.get("score")) or 0.0
            if not isfinite(score):
                continue
            if metric == "euclidean":
                score = 1 / (1 + score)
            if score >= params.get("minScore", float("-inf")):
                matches.append(
                    VectorSearchResult(record=self._record(row), score=score)
                )
        return matches

    @staticmethod
    def _record(row: Mapping[str, object]) -> VectorRecord:
        record_id = row.get("id")
        if not isinstance(record_id, str):
            raise VectorStoreError("Pinecone returned an invalid vector ID")
        return vector_record(record_id, row.get("values"), row.get("metadata"))

    async def fetch(self, params: VectorFetchParams) -> list[VectorRecord]:
        ids = params["ids"]
        if not ids:
            return []
        endpoint, _, _ = await self._index(params["collection"])
        query = urlencode({"ids": list(ids)}, doseq=True)
        result = object_fields(
            await self._call("GET", f"{endpoint}/vectors/fetch?{query}")
        )
        return [
            self._record(object_fields(item))
            for item in object_fields(result.get("vectors")).values()
        ]

    async def delete(self, params: VectorDeleteParams) -> None:
        if params["ids"]:
            endpoint, _, _ = await self._index(params["collection"])
            await self._call(
                "POST", endpoint + "/vectors/delete", {"ids": list(params["ids"])}
            )
