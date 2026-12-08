"""Offline-capable local embeddings with a supervised CPU inference process."""

import asyncio
import json
import os
import sys
from asyncio.subprocess import DEVNULL, PIPE, Process
from collections.abc import Sequence
from math import isfinite
from pathlib import Path

from molecule_api.ai_embeddings import EmbeddingResult, EmbedParams
from molecule_api.bonds.embedding_wire import (
    TextEmbeddings,
    empty_result,
    object_fields,
    texts_for,
    validated_vectors,
)
from molecule_api.bonds.embedding_worker import (
    MediaProcessInput,
    ModelProcessConfig,
    Pooling,
)

DEFAULT_MODEL = "Xenova/bge-small-en-v1.5"


def positive_setting(value: float | str | None, fallback: int) -> int:
    try:
        number = float(value) if value is not None else 0
    except (ValueError, OverflowError):
        return fallback
    return max(1, int(number)) if isfinite(number) and number > 0 else fallback


class LocalEmbeddingProcess:
    def __init__(
        self, config: ModelProcessConfig, *, batch_size: int, timeout: float
    ) -> None:
        self._config, self._batch_size, self._timeout = config, batch_size, timeout
        self._worker: Process | None = None
        self._reap: asyncio.Task[int] | None = None
        self._requests = asyncio.Lock()
        self._generation = 0
        self._closed = False

    @staticmethod
    async def _send(process: Process, value: object) -> None:
        if process.stdin is None:
            raise BrokenPipeError
        process.stdin.write((json.dumps(value, separators=(",", ":")) + "\n").encode())
        await process.stdin.drain()

    def _start_reap(self) -> None:
        self._generation += 1
        if (process := self._worker) is not None:
            self._worker = None
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
            self._reap = asyncio.create_task(process.wait())

    async def _process(self, generation: int) -> Process:
        if self._reap is not None:
            await asyncio.shield(self._reap)
        if self._closed:
            raise RuntimeError("Local embeddings provider is closed")
        if generation != self._generation:
            raise RuntimeError("The previous local embeddings worker stopped")
        if self._worker is None:
            process = await asyncio.create_subprocess_exec(
                sys.executable,
                "-m",
                "molecule_api.bonds.embedding_worker",
                stdin=PIPE,
                stdout=PIPE,
                stderr=DEVNULL,
                limit=16_777_216,
                env={
                    **os.environ,
                    "TOKENIZERS_PARALLELISM": "false",
                    "HF_HUB_DISABLE_PROGRESS_BARS": "1",
                },
            )
            self._worker = process
            if generation != self._generation or self._closed:
                self._start_reap()
                raise RuntimeError(
                    "The local embeddings worker stopped before initialization"
                )
            await self._send(process, self._config)
        return self._worker

    async def extract(
        self, inputs: Sequence[str | MediaProcessInput]
    ) -> list[list[float]]:
        if not inputs:
            return []
        generation = self._generation
        owns_worker = False
        try:
            async with asyncio.timeout(self._timeout):
                async with self._requests:
                    owns_worker = True
                    worker = await self._process(generation)
                    if worker.stdout is None:
                        raise BrokenPipeError
                    vectors = []
                    for start in range(0, len(inputs), self._batch_size):
                        batch = list(inputs[start : start + self._batch_size])
                        await self._send(worker, batch)
                        line = await worker.stdout.readline()
                        if not line:
                            raise BrokenPipeError
                        result = object_fields(json.loads(line))
                        if "error" in result:
                            raise RuntimeError(str(result["error"]))
                        vectors.extend(
                            validated_vectors(result.get("vectors"), len(batch))
                        )
                    return vectors
        except TimeoutError:
            if generation == self._generation:
                self._start_reap()
            raise TimeoutError("Local embeddings request timed out") from None
        except asyncio.CancelledError:
            if owns_worker and generation == self._generation:
                self._start_reap()
            raise
        except (OSError, ValueError):
            if generation == self._generation:
                self._start_reap()
            message = (
                "Local embeddings provider is closed"
                if self._closed
                else "The local embeddings worker stopped"
            )
            raise RuntimeError(message) from None

    async def close(self) -> None:
        self._closed = True
        self._start_reap()
        if self._reap is not None:
            await asyncio.shield(self._reap)


class LocalEmbeddings(TextEmbeddings):
    name = "local"

    def __init__(
        self,
        *,
        model: str | None = None,
        pooling: Pooling = "cls",
        normalize: bool = True,
        cache_dir: str | Path | None = None,
        local_model_path: str | Path | None = None,
        allow_remote_models: bool | None = None,
        batch_size: int | None = None,
        inference_threads: int | None = None,
        request_timeout_ms: int | None = None,
    ) -> None:
        self._model = model or os.getenv("MOL_EMBEDDINGS_LOCAL_MODEL") or DEFAULT_MODEL
        local_path = local_model_path or os.getenv("MOL_EMBEDDINGS_LOCAL_MODEL_PATH")
        cache = cache_dir or os.getenv("MOL_EMBEDDINGS_LOCAL_CACHE_DIR")
        batch_size = positive_setting(
            batch_size
            if batch_size is not None
            else os.getenv("MOL_EMBEDDINGS_LOCAL_BATCH_SIZE"),
            32,
        )
        threads = positive_setting(
            inference_threads
            if inference_threads is not None
            else os.getenv("MOL_EMBEDDINGS_LOCAL_THREADS"),
            1,
        )
        timeout = positive_setting(
            request_timeout_ms
            if request_timeout_ms is not None
            else os.getenv("MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS"),
            300_000,
        )
        if pooling not in ("cls", "mean", "none"):
            raise ValueError("Local embeddings pooling must be cls, mean, or none")
        self._worker = LocalEmbeddingProcess(
            {
                "model": self._model,
                "filename": "onnx/model.onnx",
                "local_path": str(local_path) if local_path else None,
                "cache_dir": str(cache) if cache else None,
                "allow_remote": allow_remote_models
                if allow_remote_models is not None
                else not local_path,
                "pooling": pooling,
                "normalize": normalize,
                "threads": threads,
                "truncate_encoded_tokens": True,
            },
            batch_size=batch_size,
            timeout=min(timeout, 2_147_483_647) / 1000,
        )

    async def embed(self, params: EmbedParams) -> EmbeddingResult:
        result = empty_result(self._model)
        result["embeddings"] = await self._worker.extract(texts_for(params["input"]))
        return result

    async def close(self) -> None:
        await self._worker.close()
