"""Elasticsearch mappings, indexed document operations, and full-text search."""

import asyncio
import os
from base64 import b64encode
from collections.abc import Mapping, Sequence
from time import monotonic_ns
from urllib.parse import quote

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

_FIELD_TYPES = {
    "text": "text",
    "keyword": "keyword",
    "number": "double",
    "boolean": "boolean",
    "date": "date",
    "geo": "geo_point",
}


class Elasticsearch:
    """Use a configured Elasticsearch cluster with optional API key or basic authentication."""

    def __init__(
        self,
        node: str = "http://127.0.0.1:9200",
        *,
        api_key: str | None = None,
        username: str | None = None,
        password: str | None = None,
        timeout: float = 30,
        max_retries: int = 3,
        index_prefix: str = "",
    ) -> None:
        if max_retries < 0:
            raise ValueError("Elasticsearch retry count cannot be negative")
        self._client = JsonHttpClient(
            node,
            timeout=timeout,
            known_error_codes=frozenset({"resource_already_exists_exception"}),
        )
        self._headers: dict[str, str] = {}
        if api_key:
            self._headers["Authorization"] = f"ApiKey {api_key}"
        elif username and password:
            basic = b64encode(f"{username}:{password}".encode()).decode("ascii")
            self._headers["Authorization"] = f"Basic {basic}"
        self._max_retries = max_retries
        self._prefix = index_prefix

    @classmethod
    def from_environment(cls) -> "Elasticsearch":
        """Read the cluster URL and the existing password or API key configuration."""
        return cls(
            os.getenv("ELASTICSEARCH_URL", "http://127.0.0.1:9200"),
            api_key=os.getenv("ELASTICSEARCH_API_KEY"),
            username=os.getenv("ELASTICSEARCH_USERNAME"),
            password=os.getenv("ELASTICSEARCH_PASSWORD"),
        )

    def _index_name(self, name: str) -> str:
        return f"{self._prefix}-{name}" if self._prefix else name

    def _index(self, name: str) -> str:
        return quote(self._index_name(name), safe="")

    async def _request(
        self,
        method: str,
        path: str,
        body: object | None = None,
        *,
        query: Mapping[str, str] | None = None,
        bulk: bool = False,
    ):
        for attempt in range(self._max_retries + 1):
            try:
                _, result = await self._client.request(
                    method,
                    path,
                    body=body,
                    query=query or {},
                    headers=self._headers,
                    ndjson=bulk,
                    response_format="json",
                )
                return result
            except VendorError as error:
                if error.status in {401, 403}:
                    raise VendorError(
                        "UNAUTHORIZED",
                        "Elasticsearch rejected authentication. Check the API key or username and password.",
                        error.status,
                    ) from None
                transient = error.status is None or error.status in {429, 502, 503, 504}
                if not transient or attempt == self._max_retries:
                    raise
                await asyncio.sleep(
                    min(error.retry_after_seconds or 0.1 * (attempt + 1), 5)
                )

    async def create_index(self, name: str, schema: IndexSchema | None = None) -> None:
        """Create an index and translate the portable field definitions to native mappings."""
        body: dict[str, object] = {}
        if schema is not None:
            filterable = set(schema.get("filterableFields", ()))
            if any(
                field in filterable and kind == "text"
                for field, kind in schema["fields"].items()
            ):
                raise ValueError(
                    "Elasticsearch exact-match filters require keyword fields"
                )
            body["mappings"] = {
                "properties": {
                    field: {"type": _FIELD_TYPES[kind]}
                    for field, kind in schema["fields"].items()
                }
            }
        path = self._index(name)
        try:
            await self._request("HEAD", path)
        except VendorError as error:
            if error.status != 404:
                raise
        else:
            return
        try:
            await self._request("PUT", path, body)
        except VendorError as error:
            if error.vendor_code != "resource_already_exists_exception":
                raise

    async def delete_index(self, name: str) -> None:
        """Delete an index and its indexed content."""
        await self._request("DELETE", self._index(name))

    async def index(self, name: str, id: str, document: Document) -> None:
        """Write a document and wait for it to be visible to search."""
        await self._request(
            "PUT",
            f"{self._index(name)}/_doc/{quote(id, safe='')}",
            document,
            query={"refresh": "wait_for"},
        )

    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult:
        """Use the Elasticsearch bulk protocol and report per-document outcomes."""
        errors: dict[str, str] = {}
        failed = 0
        if documents:
            operations = []
            for entry in documents:
                operations.extend(
                    (
                        {
                            "index": {
                                "_index": self._index_name(name),
                                "_id": entry["id"],
                            }
                        },
                        entry["document"],
                    )
                )
            response = await self._request(
                "POST", "_bulk", operations, query={"refresh": "wait_for"}, bulk=True
            )
            items = response.get("items", [])
            if len(items) != len(documents):
                raise VendorError(
                    "UPSTREAM_ERROR", "Elasticsearch returned incomplete bulk results."
                )
            for entry, item in zip(documents, items, strict=True):
                operation = item.get("index", {})
                if operation.get("error"):
                    failed += 1
                    errors[entry["id"]] = "Elasticsearch rejected the document."
        return {"indexed": len(documents) - failed, "failed": failed, "errors": errors}

    async def search(self, name: str, query: SearchQuery) -> SearchResult:
        """Return query hits, aggregation buckets, and HTML-escaped highlights."""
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
        browse = not query["text"].strip()
        search_query: dict[str, object] = {
            "must": [
                {"match_all": {}}
                if browse
                else {"multi_match": {"query": query["text"], "type": "best_fields"}}
            ]
        }
        if filters := query.get("filters"):
            search_query["filter"] = [
                {"term": {field: {"value": value}}} for field, value in filters.items()
            ]
        body: dict[str, object] = {
            "query": {"bool": search_query},
            "from": (page - 1) * per_page,
            "size": per_page,
            "track_total_hits": True,
        }
        if sorts := query.get("sort"):
            body["sort"] = [
                {sort["field"]: {"order": sort["direction"]}} for sort in sorts
            ]
        if query.get("highlight") and not browse:
            body["highlight"] = {
                "fields": {"*": {}},
                "pre_tags": ["<em>"],
                "post_tags": ["</em>"],
                "encoder": "html",
            }
        facets = query.get("facets", ())
        if facets:
            body["aggs"] = {
                field: {"terms": {"field": field, "size": 100}} for field in facets
            }
        result = await self._request("POST", f"{self._index(name)}/_search", body)
        hits: list[SearchHit] = []
        received = result.get("hits", {})
        for item in received.get("hits", []):
            hit: SearchHit = {
                "id": item.get("_id", ""),
                "score": item.get("_score") or 0,
                "document": item.get("_source") or {},
            }
            if item.get("highlight"):
                hit["highlights"] = item["highlight"]
            hits.append(hit)
        total = received.get("total", 0)
        response: SearchResult = {
            "hits": hits,
            "total": total.get("value", 0) if isinstance(total, dict) else total,
            "page": page,
            "perPage": per_page,
            "processingTimeMs": (monotonic_ns() - start) // 1_000_000,
        }
        aggregations = result.get("aggregations", {})
        if counts := {
            field: [
                {"value": str(item["key"]), "count": item["doc_count"]}
                for item in aggregations[field].get("buckets", [])
            ]
            for field in facets
            if field in aggregations
        }:
            response["facets"] = counts
        return response

    async def delete(self, name: str, id: str) -> None:
        """Remove a document and wait for the removal to reach search."""
        await self._request(
            "DELETE",
            f"{self._index(name)}/_doc/{quote(id, safe='')}",
            query={"refresh": "wait_for"},
        )

    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]:
        """Return typeahead labels using prefix or automatic fuzzy matching."""
        options = options or {}
        match = {
            "query": query,
            **(
                {"fuzziness": "AUTO"}
                if options.get("fuzzy")
                else {"type": "phrase_prefix"}
            ),
        }
        if "fields" in options:
            match["fields"] = list(options["fields"])
        result = await self._request(
            "POST",
            f"{self._index(name)}/_search",
            {"query": {"multi_match": match}, "size": options.get("limit", 10)},
        )
        return [
            {
                "text": next(
                    (
                        value
                        for value in (hit.get("_source") or {}).values()
                        if isinstance(value, str)
                    ),
                    "",
                ),
                "score": hit.get("_score") or 0,
            }
            for hit in result.get("hits", {}).get("hits", [])
        ]

    async def get_document(self, name: str, id: str) -> Document | None:
        """Read a document, including a clean result for a missing ID."""
        try:
            response = await self._request(
                "GET", f"{self._index(name)}/_doc/{quote(id, safe='')}"
            )
        except VendorError as error:
            if error.status == 404:
                return None
            raise
        return response.get("_source")
