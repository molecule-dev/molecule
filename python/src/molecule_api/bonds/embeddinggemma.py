"""EmbeddingGemma CPU inference with task prefixes and trained output sizes."""

import asyncio
import os
from base64 import b64encode
from collections.abc import Sequence
from math import hypot
from pathlib import Path
from typing import cast

import httpx

from molecule_api.ai_embeddings import (
    EmbedContentParams,
    EmbeddingInputType,
    EmbeddingModality,
    EmbeddingResult,
    EmbeddingTask,
    EmbedMediaSource,
    EmbedParams,
)
from molecule_api.bonds.embedding_prefixes import apply_task_prefix, is_embedding_task
from molecule_api.bonds.embedding_wire import TextEmbeddings, empty_result, texts_for
from molecule_api.bonds.embedding_worker import MediaProcessInput
from molecule_api.bonds.local_embeddings import LocalEmbeddingProcess, positive_setting
from molecule_api.bonds.private_endpoint import PrivateEndpoint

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
_WAV = frozenset({"audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave"})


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
        enabled: list[EmbeddingModality] = ["text"]
        for mode in requested:
            if not mode:
                continue
            if mode not in ("text", "image", "audio"):
                raise ValueError("EmbeddingGemma modalities are text, image, and audio")
            if mode not in enabled:
                enabled.append(cast(EmbeddingModality, mode))
        self.modalities = tuple(enabled)
        self._media = PrivateEndpoint(30)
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
                "modalities": self.modalities,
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
        task, side = params.get("task", self._task), params.get("inputType", "document")
        size = _dimensions(params.get("dimensions", self._dimensions))
        result = empty_result(self._model)
        for item in params["inputs"]:
            if "video" in item:
                raise ValueError(
                    "EmbeddingGemma video inputs require sampled frames passed as images"
                )
            if not {"text", "image", "audio"}.intersection(item):
                raise ValueError(
                    "An EmbeddingGemma content input requires text, image, or audio"
                )
            request: MediaProcessInput = {}
            if "image" in item:
                if "image" not in self.modalities:
                    raise ValueError(
                        "Enable the image modality before embedding an image"
                    )
                request["image"] = await self._media_data(item["image"])
            if "audio" in item:
                if "audio" not in self.modalities:
                    raise ValueError("Enable the audio modality before embedding audio")
                request["audio"] = await self._media_data(item["audio"], audio=True)
            if "text" in item:
                text = item["text"]
                if "image" in request and "<|image|>" not in text:
                    text += " <|image|>"
                if "audio" in request and "<|audio|>" not in text:
                    text += " <|audio|>"
                text = (
                    apply_task_prefix(text, task, side)
                    if self._apply_prefixes
                    else text
                )
                if not request:
                    vector = (await self._worker.extract([text]))[0]
                    result["embeddings"].append(truncate_embedding(vector, size))
                    continue
                request["text"] = text
            vector = (await self._worker.extract([request]))[0]
            result["embeddings"].append(truncate_embedding(vector, size))
        return result

    async def _media_data(
        self, source: EmbedMediaSource, *, audio: bool = False
    ) -> str:
        if isinstance(source, dict):
            mime = source.get("mimeType", "")
            if audio and mime and mime.lower() not in _WAV:
                raise ValueError("EmbeddingGemma audio inputs must use WAV encoding")
            source = source["data"]
        if isinstance(source, bytes):
            return b64encode(source).decode("ascii")
        try:
            if source.lower().startswith(("http://", "https://")):
                url = httpx.URL(source)
                for _ in range(10):
                    if url.scheme not in ("http", "https") or url.userinfo:
                        raise ValueError("Invalid EmbeddingGemma media URL")
                    response = await self._media.get(str(url))
                    if response.is_redirect and (
                        location := response.headers.get("location")
                    ):
                        url = url.join(location)
                    elif response.is_success:
                        return b64encode(response.content).decode("ascii")
                    else:
                        raise ValueError(
                            "Could not read EmbeddingGemma media from its URL"
                        )
                raise ValueError("EmbeddingGemma media exceeded its redirect limit")
            raw = await asyncio.to_thread(Path(source).read_bytes)
        except (OSError, httpx.HTTPError, httpx.InvalidURL):
            raise ValueError("Could not read the EmbeddingGemma media source") from None
        return b64encode(raw).decode("ascii")

    async def close(self) -> None:
        await self._worker.close()
        await self._media.close()
