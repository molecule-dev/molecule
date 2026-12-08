"""OpenAI's indexed embeddings response with ordered batch aggregation."""

import os
from urllib.parse import urlsplit

from molecule_api.ai_embeddings import EmbeddingResult, EmbedParams
from molecule_api.bonds.embedding_wire import (
    TextEmbeddings,
    empty_result,
    merge_result,
    object_fields,
    post_embedding_batch,
    texts_for,
    token_count,
    validated_vectors,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.secrets import SecretDefinition

_RETRIES = frozenset({429, 503, 529})


class OpenAIEmbeddings(TextEmbeddings):
    name = "openai"
    secret_definitions = (
        SecretDefinition(
            "OPENAI_API_KEY",
            "OpenAI API key.",
            help_url="https://platform.openai.com/api-keys",
        ),
    )

    def __init__(
        self,
        *,
        api_key: str | None = None,
        default_model: str = "text-embedding-3-small",
        base_url: str | None = None,
        max_batch_size: int = 2048,
        dimensions: int | None = None,
        timeout: float = 60,
    ) -> None:
        self._api_key = api_key if api_key is not None else os.getenv("OPENAI_API_KEY")
        self._model, self._dimensions = default_model, dimensions
        if type(max_batch_size) is not int or not 1 <= max_batch_size < 2**53:
            raise ValueError("OpenAI embedding batch size must be a positive integer")
        self._batch_size = max_batch_size
        base = (
            base_url or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com"
        ).rstrip("/")
        if not base.endswith("/v1"):
            base += "/v1"
        self._official = urlsplit(base).hostname == "api.openai.com"
        self._http = JsonHttpClient(base, timeout=timeout, max_bytes=170_000_000)

    async def embed(self, params: EmbedParams) -> EmbeddingResult:
        model = params.get("model")
        if model is None:
            model = self._model
        inputs = texts_for(params["input"])
        result = empty_result(model)
        if not inputs:
            return result
        if not self._api_key and self._official:
            raise VendorError(
                "NOT_CONFIGURED", "Set OPENAI_API_KEY to use OpenAI embeddings."
            )
        dimensions = params.get("dimensions")
        if dimensions is None:
            dimensions = self._dimensions
        headers = {"Authorization": f"Bearer {self._api_key}"} if self._api_key else {}
        for start in range(0, len(inputs), self._batch_size):
            batch = inputs[start : start + self._batch_size]
            body: dict[str, object] = {
                "model": model,
                "input": batch,
                "encoding_format": "float",
            }
            if dimensions is not None:
                body["dimensions"] = dimensions
            response = await post_embedding_batch(
                self._http, "embeddings", body, headers, _RETRIES
            )
            ordered: list[object] = [None] * len(batch)
            data = response.get("data")
            if isinstance(data, list):
                for item in data:
                    row = object_fields(item)
                    index = row.get("index")
                    if isinstance(index, float) and index.is_integer():
                        index = int(index)
                    if (
                        type(index) is not int
                        or not 0 <= index < len(batch)
                        or ordered[index] is not None
                    ):
                        raise VendorError(
                            "UPSTREAM_ERROR",
                            "OpenAI returned an invalid embedding index.",
                        )
                    ordered[index] = row.get("embedding")
            usage = object_fields(response.get("usage"))
            actual_model = response.get("model")
            merge_result(
                result,
                {
                    "embeddings": validated_vectors(ordered, len(batch)),
                    "model": actual_model if isinstance(actual_model, str) else model,
                    "usage": {
                        "promptTokens": token_count(usage.get("prompt_tokens")),
                        "totalTokens": token_count(usage.get("total_tokens")),
                    },
                },
            )
        return result
