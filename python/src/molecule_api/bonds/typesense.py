"""Typesense collection lifecycle, full-text queries, and bulk document imports."""

import asyncio
import json
import os
import re
from collections.abc import Mapping, Sequence
from html import escape
from math import isfinite
from time import monotonic_ns
from typing import TypedDict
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

_FIELD_TYPES = {
    "text": "string*",
    "keyword": "string",
    "number": "float",
    "boolean": "bool",
    "date": "int64",
    "geo": "geopoint",
}


class TypesenseNode(TypedDict):
    host: str
    port: int
    protocol: str


def _node_url(node: str | TypesenseNode) -> str:
    if isinstance(node, str):
        return node
    host = node["host"]
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{node['protocol']}://{host}:{node['port']}"


def _result_document(hit: Mapping[str, object]) -> Mapping[str, object]:
    document = hit.get("document")
    return document if isinstance(document, Mapping) else {}


def _similarity_score(hit: Mapping[str, object]) -> float:
    score = hit.get("text_match")
    if type(score) is int or (type(score) is float and isfinite(score)):
        return score
    return 0


def _collection(name: str) -> str:
    return f"collections/{quote(name, safe='')}"


def _filter_expression(field: str, value: object) -> str:
    if not re.fullmatch(r"[\w.-]+", field):
        raise ValueError("Invalid Typesense filter field")
    if isinstance(value, str):
        if "`" in value:
            raise ValueError("Typesense string filters cannot contain backticks")
        return f"{field}:=`{value}`"
    return f"{field}:={json.dumps(value, separators=(',', ':'))}"


class Typesense:
    """Use configured Typesense nodes without exposing credentials in failures."""

    def __init__(
        self,
        nodes: Sequence[str | TypesenseNode] = ("http://127.0.0.1:8108",),
        api_key: str = "",
        *,
        timeout: float = 5,
        retries: int = 3,
    ) -> None:
        if not nodes or retries < 0:
            raise ValueError(
                "Typesense requires at least one node and a nonnegative retry count"
            )
        self._nodes = [
            JsonHttpClient(_node_url(node), timeout=timeout) for node in nodes
        ]
        self._headers = {"X-TYPESENSE-API-KEY": api_key} if api_key else {}
        self._retries = retries

    @classmethod
    def from_environment(cls) -> "Typesense":
        """Resolve Typesense coordinates and its optional API key from the environment."""
        protocol = os.getenv("TYPESENSE_PROTOCOL", "http")
        host = os.getenv("TYPESENSE_HOST", "127.0.0.1")
        port = os.getenv("TYPESENSE_PORT", "8108")
        return cls([f"{protocol}://{host}:{port}"], os.getenv("TYPESENSE_API_KEY", ""))

    async def _request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, str] | None = None,
        body: object | None = None,
        ndjson: bool = False,
    ):
        for attempt in range(self._retries + 1):
            client = self._nodes[attempt % len(self._nodes)]
            try:
                _, data = await client.request(
                    method,
                    path,
                    query=query or {},
                    body=body,
                    headers=self._headers,
                    ndjson=ndjson,
                )
                return data
            except VendorError as error:
                transient = (
                    error.status is None or error.status == 429 or error.status >= 500
                )
                if attempt == self._retries or not transient:
                    raise
                await asyncio.sleep(
                    min(error.retry_after_seconds or 0.1 * (attempt + 1), 5)
                )

    async def create_index(self, name: str, schema: IndexSchema | None = None) -> None:
        """Create a Typesense collection with the declared types and field roles."""
        fields: list[dict[str, object]] = [{"name": ".*", "type": "auto"}]
        if schema is not None:
            fields = [
                {
                    "name": field,
                    "type": _FIELD_TYPES[kind],
                    "facet": field in schema.get("filterableFields", ()),
                    "sort": field in schema.get("sortableFields", ()),
                    # The search contract accepts textual arrays as well as scalar text.
                    **({"optional": True} if kind == "text" else {}),
                }
                for field, kind in schema["fields"].items()
            ]
        try:
            await self._request(
                "POST",
                "collections",
                body={"name": name, "fields": fields, "enable_nested_fields": True},
            )
        except VendorError as error:
            if error.status != 409:
                raise

    async def delete_index(self, name: str) -> None:
        """Remove a collection and all of its documents."""
        await self._request("DELETE", _collection(name))

    async def index(self, name: str, id: str, document: Document) -> None:
        """Upsert a single document at its public ID."""
        await self._request(
            "POST",
            f"{_collection(name)}/documents",
            query={"action": "upsert"},
            body={"id": id, **document},
        )

    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult:
        """Report exactly which documents the NDJSON import accepted."""
        errors: dict[str, str] = {}
        failed = 0
        if documents:
            data = await self._request(
                "POST",
                f"{_collection(name)}/documents/import",
                query={"action": "upsert"},
                ndjson=True,
                body=[{"id": doc["id"], **doc["document"]} for doc in documents],
            )
            if not isinstance(data, list) or len(data) != len(documents):
                raise VendorError(
                    "UPSTREAM_ERROR",
                    "Typesense returned an incomplete import response.",
                )
            for entry, result in zip(documents, data, strict=True):
                if result.get("success") is not True:
                    failed += 1
                    errors[entry["id"]] = "Typesense rejected the document."
        return {"indexed": len(documents) - failed, "failed": failed, "errors": errors}

    async def _search(self, name: str, params: dict[str, str]):
        return await self._request(
            "GET", f"{_collection(name)}/documents/search", query=params
        )

    async def _search_page(
        self, name: str, params: dict[str, str], page: int, per_page: int
    ):
        # Typesense caps individual requests at 250 hits. The Molecule contract
        # exposes a larger logical page to callers such as Article indexing.
        maximum = 250
        if per_page <= maximum:
            return await self._search(
                name, {**params, "page": str(page), "per_page": str(per_page)}
            )
        first = None
        offset = (page - 1) * per_page
        for start in range(0, per_page, maximum):
            size = min(maximum, per_page - start)
            result = await self._search(
                name, {**params, "offset": str(offset + start), "limit": str(size)}
            )
            if first is None:
                first = result
            else:
                first["hits"].extend(result.get("hits", []))
            if (
                len(result.get("hits", [])) < size
                or offset + start + size >= result["found"]
            ):
                break
        return first

    async def search(self, name: str, query: SearchQuery) -> SearchResult:
        """Map search hits, text-match ranking, highlighted snippets, and facet counts."""
        started = monotonic_ns()
        page = query.get("page", 1)
        per_page = query.get("perPage", 20)
        if (
            type(page) is not int
            or type(per_page) is not int
            or page < 1
            or per_page < 0
        ):
            raise ValueError("Invalid search page or perPage")
        params = {
            "q": query["text"] if query["text"].strip() else "*",
            "query_by": "*",
        }
        if filters := query.get("filters"):
            params["filter_by"] = " && ".join(
                _filter_expression(field, value) for field, value in filters.items()
            )
        if sorts := query.get("sort"):
            params["sort_by"] = ",".join(
                f"{field['field']}:{field['direction']}" for field in sorts
            )
        if facets := query.get("facets"):
            params["facet_by"] = ",".join(facets)
        marker = uuid4().hex if query.get("highlight") else ""
        if marker:
            params.update(
                highlight_full_fields="*",
                highlight_start_tag=f"{marker}[",
                highlight_end_tag=f"{marker}]",
            )
        data = await self._search_page(name, params, page, per_page)
        hits: list[SearchHit] = []
        for item in data.get("hits") or ():
            doc = _result_document(item)
            document_id = doc.get("id")
            hit: SearchHit = {
                "id": str(document_id) if document_id is not None else "",
                "score": _similarity_score(item),
                "document": {key: value for key, value in doc.items() if key != "id"},
            }
            if marker:
                highlights = {}
                for part in item.get("highlights") or ():
                    if isinstance(snippet := part.get("snippet"), str):
                        safe = (
                            escape(snippet, quote=False)
                            .replace(f"{marker}[", "<em>")
                            .replace(f"{marker}]", "</em>")
                        )
                        highlights[part["field"]] = [safe]
                if highlights:
                    hit["highlights"] = highlights
            hits.append(hit)
        result: SearchResult = {
            "hits": hits,
            "total": data.get("found", 0),
            "page": page,
            "perPage": per_page,
            "processingTimeMs": (monotonic_ns() - started) // 1_000_000,
        }
        if data.get("facet_counts"):
            result["facets"] = {
                bucket["field_name"]: [
                    {"value": cell["value"], "count": cell["count"]}
                    for cell in bucket["counts"]
                ]
                for bucket in data["facet_counts"]
            }
        return result

    async def delete(self, name: str, id: str) -> None:
        """Remove a single indexed document."""
        await self._request(
            "DELETE", f"{_collection(name)}/documents/{quote(id, safe='')}"
        )

    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]:
        """Return prefix matches with optional field selection and fuzzy matching."""
        options = options or {}
        params = {
            "q": query,
            "query_by": ",".join(options["fields"]) if "fields" in options else "*",
            "prefix": "true",
            "per_page": str(options.get("limit", 10)),
        }
        if options.get("fuzzy"):
            params["num_typos"] = "2"
        data = await self._search(name, params)
        return [
            {
                "text": next(
                    (
                        value
                        for key, value in _result_document(hit).items()
                        if key != "id" and isinstance(value, str)
                    ),
                    "",
                ),
                "score": _similarity_score(hit),
            }
            for hit in data.get("hits") or ()
        ]

    async def get_document(self, name: str, id: str) -> Document | None:
        """Read a document, returning None when it does not exist."""
        try:
            value = await self._request(
                "GET", f"{_collection(name)}/documents/{quote(id, safe='')}"
            )
        except VendorError as error:
            if error.status == 404:
                return None
            raise
        return {key: item for key, item in value.items() if key != "id"}
