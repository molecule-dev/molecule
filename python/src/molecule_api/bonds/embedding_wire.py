"""Validate embedding responses and aggregate usage across vendor batches."""

import asyncio
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from sys import float_info
from typing import ClassVar

from molecule_api.ai_embeddings import EmbeddingResult, EmbedParams
from molecule_api.bonds.json_http import JsonHttpClient, VendorError


def empty_result(model: str) -> EmbeddingResult:
    return {
        "embeddings": [],
        "model": model,
        "usage": {"promptTokens": 0, "totalTokens": 0},
    }


def merge_result(target: EmbeddingResult, source: EmbeddingResult) -> None:
    target["embeddings"].extend(source["embeddings"])
    target["model"] = source["model"]
    target["usage"]["promptTokens"] += source["usage"]["promptTokens"]
    target["usage"]["totalTokens"] += source["usage"]["totalTokens"]


def texts_for(value: str | Sequence[str]) -> list[str]:
    texts = [value] if isinstance(value, str) else list(value)
    if not all(isinstance(text, str) for text in texts):
        raise TypeError("Embedding inputs must be text strings")
    return texts


def object_fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def token_count(value: object) -> int:
    return value if type(value) is int and value >= 0 else 0


def validated_vectors(value: object, count: int) -> list[list[float]]:
    if not isinstance(value, list) or len(value) != count:
        raise VendorError(
            "UPSTREAM_ERROR", "Embedding response count did not match the request."
        )
    vectors: list[list[float]] = []
    for vector in value:
        if (
            not isinstance(vector, list)
            or not vector
            or not all(
                type(item) in (int, float) and -float_info.max <= item <= float_info.max
                for item in vector
            )
        ):
            raise VendorError(
                "UPSTREAM_ERROR",
                "Embedding response contained an invalid dense vector.",
            )
        vectors.append(vector)
    return vectors


async def post_embedding_batch(
    http: JsonHttpClient,
    path: str,
    body: Mapping[str, object],
    headers: Mapping[str, str],
    retry_statuses: frozenset[int],
) -> Mapping[str, object]:
    for attempt in range(4):
        try:
            _, raw = await http.post(path, body, headers)
        except VendorError as error:
            if attempt == 3 or error.status not in retry_statuses:
                raise
            delay = error.retry_after_seconds
            await asyncio.sleep(min(delay, 60) if delay is not None else 2**attempt)
        else:
            if isinstance(raw, Mapping):
                return raw
            raise VendorError(
                "UPSTREAM_ERROR", "Embedding response was not a JSON object."
            )
    raise AssertionError("All retry attempts must return or raise")


class TextEmbeddings(ABC):
    """Convenience calls shared by text and multimodal embeddings."""

    name: ClassVar[str]

    @abstractmethod
    async def embed(self, params: EmbedParams) -> EmbeddingResult:
        raise NotImplementedError

    async def embed_query(self, text: str) -> list[float]:
        result = await self.embed({"input": text, "inputType": "query"})
        return result["embeddings"][0]

    async def embed_documents(self, texts: Sequence[str]) -> list[list[float]]:
        result = await self.embed({"input": texts, "inputType": "document"})
        return result["embeddings"]
