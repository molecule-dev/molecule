"""Molecule hosted embeddings with the service's batch and character limits."""

import os
from collections.abc import Sequence

from molecule_api.ai_embeddings import EmbeddingResult, EmbedParams
from molecule_api.bonds.embedding_wire import (
    TextEmbeddings,
    empty_result,
    merge_result,
    object_fields,
    texts_for,
    token_count,
    validated_vectors,
)
from molecule_api.bonds.json_http import VendorError
from molecule_api.bonds.molecule_service import (
    MOLECULE_API_KEY_DEFINITION,
    HostedMoleculeClient,
    MoleculeServiceError,
)

MAX_INPUTS = 256
MAX_INPUT_CHARS = 32_000
MAX_BATCH_CHARS = 400_000
_HINTS = {
    401: 'Check MOLECULE_API_KEY: it must be a molecule project API key with the "broker" or "broker:embeddings" scope, and not revoked.',
    402: "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, or bond another embeddings provider.",
    429: "Too many requests for this project right now. Slow down and retry.",
    503: "molecule.dev has paused this service briefly. Retry after the Retry-After delay.",
}


def batch_embedding_inputs(inputs: Sequence[str]) -> list[list[str]]:
    batches: list[list[str]] = []
    current: list[str] = []
    chars = 0
    for text in inputs:
        length = len(text.encode("utf-16-le", errors="surrogatepass")) // 2
        if length > MAX_INPUT_CHARS:
            raise MoleculeServiceError(
                f"One input is {length} characters; the hosted service accepts at most "
                f"{MAX_INPUT_CHARS} per input. Split long documents into chunks before embedding.",
                413,
                "hostedServices.error.inputTooLarge",
            )
        if current and (len(current) >= MAX_INPUTS or chars + length > MAX_BATCH_CHARS):
            batches.append(current)
            current, chars = [], 0
        current.append(text)
        chars += length
    if current:
        batches.append(current)
    return batches


class MoleculeEmbeddings(TextEmbeddings):
    name = "molecule"
    secret_definitions = (MOLECULE_API_KEY_DEFINITION,)

    def __init__(
        self,
        *,
        api_key: str | None = None,
        services_url: str | None = None,
        default_model: str = "text-embedding-3-small",
        dimensions: int | None = None,
        timeout_ms: float = 60_000,
    ) -> None:
        self._key = api_key if api_key is not None else os.getenv("MOLECULE_API_KEY")
        self._model, self._dimensions = default_model, dimensions
        self._client = HostedMoleculeClient(
            "embeddings",
            api_key=self._key,
            services_url=services_url,
            timeout_ms=timeout_ms,
            hints=_HINTS,
            error_keys={"broker.error.capacityPaused", "hostedServices.error.invalidResponse"},
            max_bytes=64_000_000,
        )

    async def embed(self, params: EmbedParams) -> EmbeddingResult:
        if not self._key:
            raise MoleculeServiceError(
                "Set MOLECULE_API_KEY to use hosted embeddings.",
                401,
                "hostedServices.error.tokenInvalid",
            )
        model = params.get("model", self._model)
        dimensions = params.get("dimensions", self._dimensions)
        result = empty_result(model)
        for batch in batch_embedding_inputs(texts_for(params["input"])):
            payload: dict[str, object] = {"input": batch, "model": model}
            if dimensions:
                payload["dimensions"] = dimensions
            response = await self._client.post("embed", payload)
            usage = object_fields(response.get("usage"))
            actual_model = response.get("model")
            try:
                vectors = validated_vectors(response.get("embeddings"), len(batch))
            except VendorError:
                raise MoleculeServiceError(
                    "The hosted embeddings response contained invalid vectors.",
                    502,
                    "hostedServices.error.invalidResponse",
                ) from None
            merge_result(
                result,
                {
                    "embeddings": vectors,
                    "model": actual_model if isinstance(actual_model, str) else model,
                    "usage": {
                        "promptTokens": token_count(usage.get("promptTokens")),
                        "totalTokens": token_count(usage.get("totalTokens")),
                    },
                },
            )
        return result
