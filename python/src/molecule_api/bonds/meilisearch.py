"""Meilisearch index, task, and query operations over the JSON API."""

import asyncio
import json
import os
import re
from collections.abc import Sequence
from html import escape
from time import monotonic, monotonic_ns
from urllib.parse import quote
from uuid import uuid4

from molecule_api.bonds.json_http import JsonHttpClient, VendorError
from molecule_api.search import (
    BulkIndexResult,
    Document,
    IndexDocument,
    IndexSchema,
    SearchHit,
    SearchQuery,
    SearchResult,
    Suggestion,
    SuggestOptions,
)

_ERRORS = frozenset({"document_not_found", "index_not_found", "index_already_exists"})
_SEARCH_METADATA = {
    "_formatted",
    "_matchesPosition",
    "_rankingScore",
    "_rankingScoreDetails",
    "_federation",
}


def _index_path(name: str) -> str:
    return f"indexes/{quote(name, safe='')}"


def _filter_value(value: object) -> str:
    if value is None or isinstance(value, bool):
        return json.dumps(value)
    return str(value)


def _filter_expression(field: str, value: object) -> str:
    if not re.fullmatch(r"[\w.-]+", field):
        raise ValueError("Invalid Meilisearch filter field")
    escaped = _filter_value(value).replace("\\", "\\\\").replace('"', '\\"')
    return f'{field} = "{escaped}"'


class Meilisearch:
    """Use Meilisearch for full-text search without exposing service credentials."""

    def __init__(
        self,
        host: str = "http://127.0.0.1:7700",
        api_key: str = "",
        *,
        task_timeout: float = 30,
    ) -> None:
        if task_timeout < 0:
            raise ValueError("Meilisearch task timeout cannot be negative")
        self._client = JsonHttpClient(host, known_error_codes=_ERRORS)
        self._headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._task_timeout = task_timeout

    @classmethod
    def from_environment(cls) -> "Meilisearch":
        """Resolve the host and optional API key from the existing bond configuration."""
        return cls(
            os.getenv("MEILISEARCH_URL", "http://127.0.0.1:7700"),
            os.getenv("MEILISEARCH_API_KEY", ""),
        )

    async def _request(self, method: str, path: str, body: object | None = None):
        _, response = await self._client.request(
            method, path, body=body, headers=self._headers
        )
        return response

    async def _task(
        self,
        method: str,
        path: str,
        body: object | None = None,
        *,
        accept_existing: bool = False,
    ) -> None:
        queued = await self._request(method, path, body)
        uid = queued.get("taskUid") if isinstance(queued, dict) else None
        if type(uid) is not int:
            raise VendorError("UPSTREAM_ERROR", "Meilisearch returned an invalid task.")
        deadline = monotonic() + self._task_timeout if self._task_timeout else None
        while True:
            result = await self._request("GET", f"tasks/{uid}")
            state = result.get("status") if isinstance(result, dict) else None
            if state == "succeeded":
                return
            if state in {"failed", "canceled"}:
                error = result.get("error")
                code = error.get("code") if isinstance(error, dict) else None
                if accept_existing and code == "index_already_exists":
                    return
                raise VendorError(
                    "UPSTREAM_ERROR", "Meilisearch did not complete its task."
                )
            if state not in {"enqueued", "processing"}:
                raise VendorError(
                    "UPSTREAM_ERROR", "Meilisearch returned an invalid task status."
                )
            if deadline is not None and monotonic() >= deadline:
                raise VendorError("UPSTREAM_ERROR", "Meilisearch task timed out.")
            await asyncio.sleep(0.05)

    async def create_index(self, name: str, schema: IndexSchema | None = None) -> None:
        """Ensure an index exists and apply the requested searchable and sortable fields."""
        path = _index_path(name)
        try:
            await self._request("GET", path)
        except VendorError as error:
            if error.vendor_code != "index_not_found":
                raise
            await self._task(
                "POST",
                "indexes",
                {"uid": name, "primaryKey": "id"},
                accept_existing=True,
            )
        if schema is None:
            return
        attributes = {
            "searchableAttributes": schema.get("searchableFields"),
            "filterableAttributes": schema.get("filterableFields"),
            "sortableAttributes": schema.get("sortableFields"),
        }
        settings = {
            target: list(fields) for target, fields in attributes.items() if fields
        }
        if settings:
            current = await self._request("GET", f"{path}/settings")
            changes = {
                key: value
                for key, value in settings.items()
                if current.get(key) != value
            }
            if changes:
                await self._task("PATCH", f"{path}/settings", changes)

    async def delete_index(self, name: str) -> None:
        """Delete an index and wait for the removal task."""
        await self._task("DELETE", _index_path(name))

    async def index(self, name: str, id: str, document: Document) -> None:
        """Upsert a single document and wait for the indexing task."""
        await self._task(
            "POST",
            f"{_index_path(name)}/documents?primaryKey=id",
            [{"id": id, **document}],
        )

    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult:
        """Submit a batch and convert a task rejection into per-document failures."""
        if documents:
            body = [{"id": item["id"], **item["document"]} for item in documents]
            try:
                await self._task(
                    "POST", f"{_index_path(name)}/documents?primaryKey=id", body
                )
            except VendorError as error:
                return {
                    "indexed": 0,
                    "failed": len(documents),
                    "errors": {item["id"]: str(error) for item in documents},
                }
        return {"indexed": len(documents), "failed": 0, "errors": {}}

    async def search(self, name: str, query: SearchQuery) -> SearchResult:
        """Map Meilisearch ranking scores, facets, and safe formatted highlights."""
        start = monotonic_ns()
        page = query.get("page", 1)
        per_page = query.get("perPage", 20)
        if (
            type(page) is not int
            or type(per_page) is not int
            or page < 1
            or per_page < 0
        ):
            raise ValueError("Invalid search page or perPage")
        body: dict[str, object] = {
            "q": query["text"],
            "limit": per_page,
            "offset": (page - 1) * per_page,
            "showRankingScore": True,
        }
        if filters := query.get("filters"):
            body["filter"] = [
                _filter_expression(field, value) for field, value in filters.items()
            ]
        if sort := query.get("sort"):
            body["sort"] = [f"{item['field']}:{item['direction']}" for item in sort]
        marker = uuid4().hex if query.get("highlight") else ""
        if marker:
            body.update(
                attributesToHighlight=["*"],
                highlightPreTag=f"{marker}[",
                highlightPostTag=f"{marker}]",
            )
        if facets := query.get("facets"):
            body["facets"] = list(facets)
        response = await self._request("POST", f"{_index_path(name)}/search", body)
        hits: list[SearchHit] = []
        for item in response.get("hits", []):
            document = {
                key: value for key, value in item.items() if key not in _SEARCH_METADATA
            }
            hit: SearchHit = {
                "id": str(document.get("id", "")),
                "score": item.get("_rankingScore", 0),
                "document": document,
            }
            if marker:
                highlights = {}
                for field, value in item.get("_formatted", {}).items():
                    if isinstance(value, str) and f"{marker}[" in value:
                        safe = (
                            escape(value, quote=False)
                            .replace(f"{marker}[", "<em>")
                            .replace(f"{marker}]", "</em>")
                        )
                        highlights[field] = [safe]
                if highlights:
                    hit["highlights"] = highlights
            hits.append(hit)
        result: SearchResult = {
            "hits": hits,
            "total": response.get("estimatedTotalHits", len(hits)),
            "page": page,
            "perPage": per_page,
            "processingTimeMs": (monotonic_ns() - start) // 1_000_000,
        }
        if "facetDistribution" in response:
            result["facets"] = {
                field: [
                    {"value": value, "count": count}
                    for value, count in distribution.items()
                ]
                for field, distribution in response["facetDistribution"].items()
            }
        return result

    async def delete(self, name: str, id: str) -> None:
        """Remove a document and wait for the operation to finish."""
        await self._task(
            "DELETE", f"{_index_path(name)}/documents/{quote(id, safe='')}"
        )

    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]:
        """Produce scored suggestions with optional source field restriction."""
        options = options or {}
        body: dict[str, object] = {
            "q": query,
            "limit": options.get("limit", 10),
            "showRankingScore": True,
        }
        if "fields" in options:
            body["attributesToSearchOn"] = list(options["fields"])
        response = await self._request("POST", f"{_index_path(name)}/search", body)
        return [
            {
                "text": next(
                    (
                        value
                        for key, value in hit.items()
                        if key != "id"
                        and not key.startswith("_")
                        and isinstance(value, str)
                    ),
                    "",
                ),
                "score": hit.get("_rankingScore", 0),
            }
            for hit in response.get("hits", [])
        ]

    async def get_document(self, name: str, id: str) -> Document | None:
        """Read document fields or return None for an absent document in the index."""
        try:
            result = await self._request(
                "GET", f"{_index_path(name)}/documents/{quote(id, safe='')}"
            )
        except VendorError as error:
            if error.vendor_code == "document_not_found":
                return None
            raise
        return {key: value for key, value in result.items() if key != "id"}
