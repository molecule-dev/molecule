"""Shared protocol helpers for HTTP vector-store adapters."""

from collections.abc import Mapping, Sequence
from typing import cast

import httpx

from molecule_api.ai_vector_store import MetadataFilter, VectorRecord
from molecule_api.bonds.private_endpoint import PrivateEndpoint, encode_payload

CONTENT_FIELD = "_content"


class VectorStoreError(RuntimeError):
    def __init__(self, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class VectorEndpoint:
    def __init__(
        self, provider: str, headers: Mapping[str, str], timeout: float
    ) -> None:
        self._provider = provider
        self._headers = headers
        self._transport = PrivateEndpoint(timeout)

    async def call(self, method: str, url: str, payload: object = None) -> object:
        headers = self._headers
        try:
            body = None
            if payload is not None:
                body = encode_payload(payload)
                headers = {**headers, "Content-Type": "application/json"}
            response = await self._transport.request(method, url, body, headers)
        except (TimeoutError, httpx.HTTPError, httpx.InvalidURL, ValueError, TypeError):
            raise VectorStoreError(
                f"{self._provider} vector store request failed"
            ) from None
        if not response.is_success:
            raise VectorStoreError(
                f"{self._provider} vector store returned HTTP {response.status_code}",
                status=response.status_code,
            )
        if response.content:
            try:
                return response.json()
            except ValueError:
                raise VectorStoreError(
                    f"{self._provider} returned invalid JSON"
                ) from None
        return None

    async def close(self) -> None:
        await self._transport.close()


def object_fields(value: object) -> Mapping[str, object]:
    return value if isinstance(value, Mapping) else {}


def list_fields(value: object) -> list[object]:
    return value if isinstance(value, list) else []


def number(value: object) -> float | None:
    return (
        float(value)
        if isinstance(value, (int, float)) and not isinstance(value, bool)
        else None
    )


def vector_record(record_id: str, embedding: object, source: object) -> VectorRecord:
    metadata = dict(object_fields(source))
    text = metadata.pop(CONTENT_FIELD, None)
    record: VectorRecord = {
        "id": record_id,
        "embedding": cast(list[float], list_fields(embedding)),
    }
    if metadata:
        record["metadata"] = metadata
    if isinstance(text, str):
        record["content"] = text
    return record


def vector_filter(rules: Sequence[MetadataFilter]) -> dict[str, object]:
    predicates: list[dict[str, object]] = [
        {rule["field"]: {f"${rule['operator']}": rule["value"]}} for rule in rules
    ]
    return predicates[0] if len(predicates) == 1 else {"$and": predicates}
