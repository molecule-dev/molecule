"""EmbeddingGemma CPU inference with task prefixes and trained output sizes."""

import os
from collections.abc import Sequence
from math import hypot
from pathlib import Path
from typing import cast

from molecule_api.ai_embeddings import (
    EmbedContentParams,
    EmbeddingInputType,
    EmbeddingModality,
    EmbeddingResult,
    EmbeddingTask,
    EmbedParams,
)
from molecule_api.bonds.embedding_prefixes import apply_task_prefix, is_embedding_task
from molecule_api.bonds.embedding_wire import TextEmbeddings, empty_result, texts_for
from molecule_api.bonds.local_embeddings import LocalEmbeddingProcess, positive_setting

DEFAULT_MODEL = "onnx-community/embeddinggemma-2-ONNX"
MATRYOSHKA_DIMENSIONS = (768, 512, 256, 128)
_FILES = {
    "fp32": "model",
    "fp16": "model_fp16",
    "q8": "model_quantized",
    "q4": "model_q4",
    "q4f16": "model_q4f16",
}
_ENV = "MOL_EMBEDDINGS_EMBEDDINGGEMMA_"


def truncate_embedding(vector: list[float], dimensions: int) -> list[float]:
    if len(vector) <= dimensions:
        return vector
    head = vector[:dimensions]
    norm = hypot(*head)
    return [value / norm for value in head] if norm > 0 else head


def _dimensions(size: int | str) -> int:
    if isinstance(size, str) and size.isdecimal():
        size = int(size)
    if type(size) is not int or size not in MATRYOSHKA_DIMENSIONS:
        raise ValueError(
            "EmbeddingGemma dimensions must be one of 768, 512, 256, or 128"
        )
    return size


class EmbeddingGemma(TextEmbeddings):
    name = "embeddinggemma"
    modalities: tuple[EmbeddingModality, ...] = ("text",)

    def __init__(
        self,
        *,
        model: str | None = None,
        dtype: str | None = None,
        device: str | None = None,
        modalities: Sequence[EmbeddingModality] | None = None,
        dimensions: int | None = None,
        task: EmbeddingTask | None = None,
        apply_prefixes: bool = True,
        batch_size: int | None = None,
        local_model_path: str | Path | None = None,
        cache_dir: str | Path | None = None,
        allow_remote_models: bool | None = None,
    ) -> None:
        self._model = model or os.getenv(_ENV + "MODEL") or DEFAULT_MODEL
        file_type = dtype or os.getenv(_ENV + "DTYPE") or "q8"
        if file_type not in _FILES:
            raise ValueError(
                "EmbeddingGemma dtype must be fp32, fp16, q8, q4, or q4f16"
            )
        selected_device = device or os.getenv(_ENV + "DEVICE") or "cpu"
        if selected_device != "cpu":
            raise ValueError("EmbeddingGemma requires the CPU device in this adapter")
        requested = (
            modalities
            if modalities is not None
            else (
                value.strip()
                for value in os.getenv(_ENV + "MODALITIES", "text").split(",")
            )
        )
        if any(value and value != "text" for value in requested):
            raise ValueError(
                "The local EmbeddingGemma adapter supports the text modality"
            )
        configured_size = (
            dimensions
            if dimensions is not None
            else os.getenv(_ENV + "DIMENSIONS", "768")
        )
        self._dimensions = _dimensions(configured_size)
        resolved_task = task or os.getenv(_ENV + "TASK") or "search"
        if not is_embedding_task(resolved_task):
            raise ValueError("Unknown EmbeddingGemma task")
        self._task, self._apply_prefixes = (
            cast(EmbeddingTask, resolved_task),
            apply_prefixes,
        )
        batch = positive_setting(
            batch_size if batch_size is not None else os.getenv(_ENV + "BATCH_SIZE"), 16
        )
        local_path = local_model_path or os.getenv(_ENV + "MODEL_PATH")
        cache = cache_dir or os.getenv(_ENV + "CACHE_DIR")
        self._worker = LocalEmbeddingProcess(
            {
                "model": self._model,
                "filename": f"onnx/{_FILES[file_type]}.onnx",
                "local_path": str(local_path) if local_path else None,
                "cache_dir": str(cache) if cache else None,
                "allow_remote": allow_remote_models
                if allow_remote_models is not None
                else not local_path,
                "pooling": "sentence",
                "normalize": False,
                "threads": 1,
            },
            batch_size=batch,
            timeout=300,
        )

    async def _embed(
        self,
        texts: Sequence[str],
        task: EmbeddingTask,
        side: EmbeddingInputType,
        dimensions: int,
    ) -> EmbeddingResult:
        if self._apply_prefixes:
            texts = [apply_task_prefix(text, task, side) for text in texts]
        vectors = await self._worker.extract(texts)
        result = empty_result(self._model)
        result["embeddings"] = [
            truncate_embedding(vector, dimensions) for vector in vectors
        ]
        return result

    async def embed(self, params: EmbedParams) -> EmbeddingResult:
        texts = texts_for(params["input"])
        if not texts:
            return empty_result(self._model)
        return await self._embed(
            texts,
            params.get("task", self._task),
            params.get("inputType", "document"),
            _dimensions(params.get("dimensions", self._dimensions)),
        )

    async def embed_content(self, params: EmbedContentParams) -> EmbeddingResult:
        texts = []
        for item in params["inputs"]:
            if any(name in item for name in ("image", "audio", "video")):
                raise ValueError(
                    "The local EmbeddingGemma adapter supports the text modality"
                )
            if "text" not in item:
                raise ValueError("An EmbeddingGemma content input requires text")
            texts.append(item["text"])
        return await self._embed(
            texts,
            params.get("task", self._task),
            params.get("inputType", "document"),
            _dimensions(params.get("dimensions", self._dimensions)),
        )

    async def close(self) -> None:
        await self._worker.close()
