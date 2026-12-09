"""In-memory vector collections with exact similarity scans."""

import operator
from collections.abc import Mapping, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from math import dist, hypot, sumprod
from threading import RLock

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

_COMPARE = {
    "gt": operator.gt,
    "gte": operator.ge,
    "lt": operator.lt,
    "lte": operator.le,
}


@dataclass
class _Collection:
    dimension: int
    metric: DistanceMetric
    records: dict[str, VectorRecord] = field(default_factory=dict)


def _score(
    left: Sequence[float], right: Sequence[float], metric: DistanceMetric
) -> float:
    if metric == "inner_product":
        return sumprod(left, right)
    if metric == "euclidean":
        return 1 / (1 + dist(left, right))
    left_norm, right_norm = hypot(*left), hypot(*right)
    if left_norm == 0 or right_norm == 0:
        return 0.5
    cosine = sumprod(
        (value / left_norm for value in left), (value / right_norm for value in right)
    )
    return (1 + max(-1, min(1, cosine))) / 2


def _number(value: object) -> bool:
    return type(value) in (int, float)


def _equal(left: object, right: object) -> bool:
    return (
        type(left) is type(right) or _number(left) and _number(right)
    ) and left == right


def _matches(metadata: Mapping[str, object], rule: MetadataFilter) -> bool:
    field, operation, target = rule["field"], rule["operator"], rule["value"]
    if field not in metadata:
        return False
    value = metadata[field]
    if operation == "eq":
        return _equal(value, target)
    if operation == "ne":
        return not _equal(value, target)
    if operation == "in":
        return (
            isinstance(target, Sequence)
            and not isinstance(target, str)
            and any(_equal(value, item) for item in target)
        )
    if (
        operation in _COMPARE
        and isinstance(value, (int, float))
        and isinstance(target, (int, float))
    ):
        return _number(value) and _number(target) and _COMPARE[operation](value, target)
    return False


class MemoryVectorStore:
    name = "memory"

    def __init__(self) -> None:
        self._collections: dict[str, _Collection] = {}
        self._lock = RLock()

    def _require(self, name: str) -> _Collection:
        collection = self._collections.get(name)
        if collection is None:
            raise LookupError(f"Vector collection {name!r} does not exist")
        return collection

    async def create_collection(self, params: CreateCollectionParams) -> None:
        name, dimension = params["name"], params["dimension"]
        validate_dimension(dimension)
        with self._lock:
            existing = self._collections.get(name)
            if existing is not None:
                if existing.dimension != dimension:
                    raise ValueError(
                        f"Vector collection {name!r} already exists with dimension {existing.dimension}"
                    )
                return
            self._collections[name] = _Collection(
                dimension, params.get("metric", "cosine")
            )

    async def delete_collection(self, name: str) -> None:
        with self._lock:
            self._collections.pop(name, None)

    async def list_collections(self) -> list[str]:
        with self._lock:
            return sorted(self._collections)

    async def upsert(self, params: VectorUpsertParams) -> None:
        with self._lock:
            collection = self._require(params["collection"])
            records: dict[str, VectorRecord] = {}
            for source in params["records"]:
                validate_embedding(source["embedding"], collection.dimension)
                record: VectorRecord = {
                    "id": source["id"],
                    "embedding": list(source["embedding"]),
                }
                if "metadata" in source:
                    record["metadata"] = deepcopy(dict(source["metadata"]))
                if "content" in source:
                    record["content"] = source["content"]
                records[record["id"]] = record
            collection.records.update(records)

    async def query(self, params: VectorQueryParams) -> list[VectorSearchResult]:
        with self._lock:
            collection = self._require(params["collection"])
            embedding = params["embedding"]
            validate_embedding(embedding, collection.dimension)
            matches: list[tuple[float, VectorRecord]] = []
            minimum = params.get("minScore", float("-inf"))
            filters = params.get("filter", ())
            for record in collection.records.values():
                if all(_matches(record.get("metadata", {}), rule) for rule in filters):
                    score = _score(embedding, record["embedding"], collection.metric)
                    if score >= minimum:
                        matches.append((score, record))
            matches.sort(key=lambda match: match[0], reverse=True)
            return [
                {"record": deepcopy(record), "score": score}
                for score, record in matches[: params.get("topK", 10)]
            ]

    async def fetch(self, params: VectorFetchParams) -> list[VectorRecord]:
        with self._lock:
            collection = self._collections.get(params["collection"])
            if collection is None:
                return []
            return [
                deepcopy(collection.records[item])
                for item in params["ids"]
                if item in collection.records
            ]

    async def delete(self, params: VectorDeleteParams) -> None:
        with self._lock:
            collection = self._collections.get(params["collection"])
            if collection is not None:
                for item in params["ids"]:
                    collection.records.pop(item, None)
