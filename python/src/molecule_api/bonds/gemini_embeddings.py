"""Gemini text and media embeddings with task-aware input and ordered batches."""

import os
import re
from base64 import b64encode
from urllib.parse import quote, urlsplit

from molecule_api.ai_embeddings import (
    EmbedContentInput,
    EmbedContentParams,
    EmbeddingInputType,
    EmbeddingModality,
    EmbeddingResult,
    EmbeddingTask,
    EmbedMediaSource,
    EmbedParams,
)
from molecule_api.bonds.embedding_wire import (
    TextEmbeddings,
    empty_result,
    object_fields,
    post_embedding_batch,
    texts_for,
    token_count,
    validated_vectors,
)
from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.secrets import SecretDefinition

DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta"
DEFAULT_MODEL = "gemini-embedding-2"
_TASKS: dict[EmbeddingTask, str] = {
    "search": "search result",
    "question-answering": "question answering",
    "fact-checking": "fact checking",
    "code-retrieval": "code retrieval",
    "classification": "classification",
    "clustering": "clustering",
    "similarity": "sentence similarity",
}
_SYMMETRIC = frozenset({"classification", "clustering", "similarity"})
_MEDIA_MARKERS = re.compile(r"\s*<\|(image|audio|video)\|>")
_RETRIES = frozenset({429, 500, 503})
_CODES = frozenset(
    {
        "INVALID_ARGUMENT",
        "FAILED_PRECONDITION",
        "RESOURCE_EXHAUSTED",
        "PERMISSION_DENIED",
        "UNAUTHENTICATED",
        "NOT_FOUND",
        "INTERNAL",
        "UNAVAILABLE",
        "DEADLINE_EXCEEDED",
        "CANCELLED",
        "DATA_LOSS",
        "UNIMPLEMENTED",
        "OUT_OF_RANGE",
        "ALREADY_EXISTS",
        "ABORTED",
        "UNKNOWN",
    }
)


class GeminiEmbeddingsError(Exception):
    def __init__(self, message: str, status: int, code: str | None = None) -> None:
        super().__init__(f"Gemini embeddings (HTTP {status}): {message}")
        self.status, self.code = status, code


def apply_task_prefix(
    text: str, task: EmbeddingTask, input_type: EmbeddingInputType
) -> str:
    if text.startswith(("task: ", "title: ")):
        return text
    if input_type == "query" or task in _SYMMETRIC:
        return f"task: {_TASKS[task]} | query: {text}"
    return f"title: none | text: {text}"


def is_embedding_task(value: str) -> bool:
    return value in _TASKS


def _media_part(source: EmbedMediaSource, kind: str) -> dict[str, object]:
    if isinstance(source, (bytes, str)) or not source.get("mimeType"):
        raise ValueError(
            f"Gemini embeddings need the {kind} MIME type. Pass data and mimeType together."
        )
    data, mime = source["data"], source["mimeType"]
    if isinstance(data, str):
        return {"file_data": {"mime_type": mime, "file_uri": data}}
    return {"inline_data": {"mime_type": mime, "data": b64encode(data).decode("ascii")}}


class GeminiEmbeddings(TextEmbeddings):
    name = "gemini"
    modalities: tuple[EmbeddingModality, ...] = ("text", "image", "audio", "video")
    secret_definitions = (SecretDefinition("GOOGLE_AI_API_KEY", "Gemini API key."),)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        default_model: str = DEFAULT_MODEL,
        base_url: str | None = None,
        dimensions: int | None = None,
        task: EmbeddingTask = "search",
        apply_prefixes: bool = True,
        max_batch_size: int = 100,
        timeout: float = 60,
    ) -> None:
        self._key, self._base, self._model = api_key, base_url, default_model
        self._dimensions, self._task, self._apply_prefixes = (
            dimensions,
            task,
            apply_prefixes,
        )
        self._batch_size = (
            max_batch_size
            if type(max_batch_size) is int and max_batch_size >= 1
            else 100
        )
        self._timeout = timeout

    def _prefix(
        self, text: str, task: EmbeddingTask, input_type: EmbeddingInputType
    ) -> str:
        return (
            apply_task_prefix(text, task, input_type) if self._apply_prefixes else text
        )

    async def embed(self, params: EmbedParams) -> EmbeddingResult:
        task, side = params.get("task", self._task), params.get("inputType", "document")
        inputs: list[list[dict[str, object]]] = [
            [{"text": self._prefix(text, task, side)}]
            for text in texts_for(params["input"])
        ]
        return await self._run(
            inputs,
            params.get("model", self._model),
            params.get("dimensions", self._dimensions),
        )

    async def embed_content(self, params: EmbedContentParams) -> EmbeddingResult:
        task, side = params.get("task", self._task), params.get("inputType", "document")
        inputs = [self._parts(item, task, side) for item in params["inputs"]]
        return await self._run(
            inputs,
            params.get("model", self._model),
            params.get("dimensions", self._dimensions),
        )

    def _parts(
        self, item: EmbedContentInput, task: EmbeddingTask, side: EmbeddingInputType
    ) -> list[dict[str, object]]:
        parts: list[dict[str, object]] = []
        if text := _MEDIA_MARKERS.sub("", item.get("text", "")).strip():
            parts.append({"text": self._prefix(text, task, side)})
        if "image" in item:
            parts.append(_media_part(item["image"], "image"))
        if "audio" in item:
            parts.append(_media_part(item["audio"], "audio"))
        if "video" in item:
            parts.append(_media_part(item["video"], "video"))
        if not parts:
            raise ValueError(
                "Gemini embeddings need text, image, audio or video in each input."
            )
        return parts

    async def _run(
        self,
        contents: list[list[dict[str, object]]],
        model: str,
        dimensions: int | None,
    ) -> EmbeddingResult:
        result = empty_result(model)
        if not contents:
            return result
        if dimensions is not None and (
            type(dimensions) is not int or not 128 <= dimensions <= 3072
        ):
            raise ValueError(
                "Gemini embedding dimensions must be an integer from 128 to 3072."
            )
        base = self._base or os.getenv("GOOGLE_AI_BASE_URL") or DEFAULT_BASE_URL
        key = self._key
        if key is None:
            key = os.getenv("GOOGLE_AI_API_KEY") or os.getenv("GEMINI_API_KEY")
        if not key and urlsplit(base).hostname == "generativelanguage.googleapis.com":
            raise VendorError(
                "NOT_CONFIGURED", "Set GOOGLE_AI_API_KEY to use Gemini embeddings."
            )
        headers = {"x-goog-api-key": key} if key else {}
        http = JsonHttpClient(
            base,
            timeout=self._timeout,
            known_error_codes=_CODES,
            error_code_fields=("status",),
        )
        path = f"models/{quote(model, safe='')}:batchEmbedContents"
        tokens = 0
        for start in range(0, len(contents), self._batch_size):
            part = contents[start : start + self._batch_size]
            requests = []
            for fields in part:
                request: dict[str, object] = {
                    "model": f"models/{model}",
                    "content": {"parts": fields},
                }
                if dimensions is not None:
                    request["output_dimensionality"] = dimensions
                requests.append(request)
            try:
                response = await post_embedding_batch(
                    http, path, {"requests": requests}, headers, _RETRIES
                )
            except VendorError as error:
                raise GeminiEmbeddingsError(
                    str(error), error.status or 502, error.vendor_code
                ) from None
            initial = response.get("embeddings")
            vectors = (
                [object_fields(row).get("values") for row in initial]
                if isinstance(initial, list)
                else None
            )
            try:
                result["embeddings"].extend(validated_vectors(vectors, len(requests)))
            except VendorError as error:
                raise GeminiEmbeddingsError(str(error), 200) from None
            tokens += token_count(
                object_fields(response.get("usageMetadata")).get("promptTokenCount")
            )
        result["usage"] = {"promptTokens": tokens, "totalTokens": tokens}
        return result
