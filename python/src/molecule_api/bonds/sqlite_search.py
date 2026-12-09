"""SQLite FTS5 search with a durable JSON document store and atomic updates."""

import json
import sqlite3
import unicodedata
from collections.abc import Sequence
from functools import wraps
from html import escape
from time import monotonic_ns
from uuid import uuid4

from molecule_api.analytics import Analytics
from molecule_api.database import Database, identifier
from molecule_api.search import (
    BulkIndexResult,
    Document,
    FacetCount,
    IndexDocument,
    IndexSchema,
    SearchHit,
    SearchQuery,
    SearchResult,
    Suggestion,
    SuggestOptions,
)

_FTS_START = {"L", "N", "Co"}
_MAX_SAFE_INT = 2**53 - 1


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _tables(name: str) -> tuple[str, str]:
    key = name.encode("utf-16le", errors="surrogatepass").hex()
    return f"molecule_search_docs_{key}", f"molecule_search_fts_{key}"


def _match(text: str) -> str:
    words = []
    word: list[str] = []
    for character in text:
        category = unicodedata.category(character)
        if (
            category in _FTS_START
            or category[0] in _FTS_START
            or (category.startswith("M") and word)
        ):
            word.append(character)
        elif word:
            words.append("".join(word))
            word.clear()
    if word:
        words.append("".join(word))
    return " ".join(f'"{word}"*' for word in words) or '""'


def _integer(value: int, minimum: int, name: str) -> int:
    if type(value) is not int or not minimum <= value <= _MAX_SAFE_INT:
        raise ValueError(f"{name} must be a safe integer of at least {minimum}")
    return value


def _path(field: str) -> str:
    return f"$.{_json(field)}"


def _tracked(operation: str):
    def decorate(method):
        @wraps(method)
        async def tracked(self, *args, **kwargs):
            try:
                return await method(self, *args, **kwargs)
            except Exception as error:
                self._track_failure(operation, error)
                raise

        return tracked

    return decorate


class SQLiteSearch:
    """Use the bonded SQLite database for searchable documents and suggestions."""

    def __init__(self, database: Database, analytics: Analytics | None = None) -> None:
        self.database = database
        self._analytics = analytics

    def set_default_analytics(self, analytics: Analytics) -> None:
        if self._analytics is None:
            self._analytics = analytics

    def _track_failure(self, operation: str, error: Exception) -> None:
        if self._analytics is not None:
            self._analytics.track_bond_failure("search-sqlite", operation, error)

    @_tracked("createIndex")
    async def create_index(self, name: str, schema: IndexSchema | None = None) -> None:
        """Create the document table, FTS table and synchronization triggers together."""
        docs_name, fts_name = _tables(name)
        docs, fts = identifier(docs_name), identifier(fts_name)
        searchable = schema.get("searchableFields") if schema else None
        fields = ""
        if searchable is not None:
            encoded = _json(searchable).encode("utf-8").hex()
            fields = f"AND field.key IN (SELECT value FROM json_each(CAST(X'{encoded}' AS TEXT)))"
        content = (
            "(SELECT coalesce(group_concat(part.value, ' '), '') FROM json_each(new.document) AS field, "
            "json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part "
            f"WHERE field.type IN ('text', 'array') AND part.type = 'text' {fields})"
        )
        statements = (
            (
                f"CREATE TABLE IF NOT EXISTS {docs} (rowid INTEGER PRIMARY KEY, "
                "id TEXT NOT NULL UNIQUE, document TEXT NOT NULL CHECK(json_type(document) = 'object'))"
            ),
            f"CREATE VIRTUAL TABLE IF NOT EXISTS {fts} USING fts5(content)",
            (
                f"CREATE TRIGGER IF NOT EXISTS {identifier(docs_name + '_insert')} AFTER INSERT ON {docs} "
                f"BEGIN INSERT INTO {fts}(rowid, content) VALUES (new.rowid, {content}); END"
            ),
            (
                f"CREATE TRIGGER IF NOT EXISTS {identifier(docs_name + '_update')} AFTER UPDATE OF document ON {docs} "
                f"BEGIN UPDATE {fts} SET content = {content} WHERE rowid = new.rowid; END"
            ),
            (
                f"CREATE TRIGGER IF NOT EXISTS {identifier(docs_name + '_delete')} AFTER DELETE ON {docs} "
                f"BEGIN DELETE FROM {fts} WHERE rowid = old.rowid; END"
            ),
        )
        async with self.database.transaction() as connection:
            for statement in statements:
                await connection.query(statement)

    @_tracked("deleteIndex")
    async def delete_index(self, name: str) -> None:
        """Drop the backing tables and their triggers together."""
        async with self.database.transaction() as connection:
            for table in _tables(name):
                await connection.query(f"DROP TABLE IF EXISTS {identifier(table)}")

    @_tracked("index")
    async def index(self, name: str, id: str, document: Document) -> None:
        """Replace a document and its FTS entry in one statement."""
        await self._index(name, id, document)

    async def _index(self, name: str, id: str, document: Document) -> None:
        docs, _ = _tables(name)
        await self.database.query(
            f"INSERT INTO {identifier(docs)} (id, document) VALUES (?, ?) "
            "ON CONFLICT(id) DO UPDATE SET document = excluded.document",
            (id, _json(document)),
        )

    @_tracked("bulkIndex")
    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult:
        """Process a batch in one transaction while reporting per-document failures."""
        result: BulkIndexResult = {"indexed": 0, "failed": 0, "errors": {}}
        if documents:
            async with self.database.transaction():
                for document in documents:
                    try:
                        await self._index(name, document["id"], document["document"])
                    except (sqlite3.DatabaseError, TypeError, ValueError) as error:
                        self._track_failure("bulkIndex", error)
                        result["failed"] += 1
                        result["errors"][document["id"]] = "SQLite rejected the document."
                    else:
                        result["indexed"] += 1
        return result

    @_tracked("getDocument")
    async def get_document(self, name: str, id: str) -> Document | None:
        """Return the stored JSON object for a document identifier."""
        docs, _ = _tables(name)
        result = await self.database.query(
            f"SELECT document FROM {identifier(docs)} WHERE id = ?", (id,)
        )
        return json.loads(result.rows[0]["document"]) if result.rows else None

    @_tracked("delete")
    async def delete(self, name: str, id: str) -> None:
        """Remove an indexed document when it exists."""
        await self._bulk_delete(name, [id])

    @_tracked("bulkDelete")
    async def bulk_delete(self, name: str, ids: Sequence[str]) -> None:
        await self._bulk_delete(name, ids)

    async def _bulk_delete(self, name: str, ids: Sequence[str]) -> None:
        """Delete documents and their FTS entries in one parameterized statement."""
        if ids:
            docs, _ = _tables(name)
            await self.database.query(
                f"DELETE FROM {identifier(docs)} WHERE id IN (SELECT value FROM json_each(?))",
                (_json(ids),),
            )

    @_tracked("search")
    async def search(self, name: str, query: SearchQuery) -> SearchResult:
        """Read a search page, total, and facet counts from one database snapshot."""
        start = monotonic_ns()
        docs_name, fts_name = _tables(name)
        docs, fts = identifier(docs_name), identifier(fts_name)
        page = _integer(query.get("page", 1), 1, "page")
        per_page = _integer(query.get("perPage", 20), 0, "perPage")
        offset = _integer((page - 1) * per_page, 0, "offset")
        matching = bool(query["text"].strip())
        source = f"FROM {docs} AS d"
        conditions = []
        values: list[str] = []
        if matching:
            source += f" JOIN {fts} ON {fts}.rowid = d.rowid"
            conditions.append(f"{fts} MATCH ?")
            values.append(_match(query["text"]))
        for field, value in query.get("filters", {}).items():
            field_path = _path(field)
            if type(value) in (int, float):
                conditions.append(
                    "(json_type(d.document, ?) IN ('integer', 'real') "
                    "AND json_extract(d.document, ?) = json_extract(?, '$'))"
                )
                values.extend((field_path, field_path, _json(value)))
            else:
                conditions.append("(d.document -> ?) = ?")
                values.extend((field_path, _json(value)))
        if conditions:
            source += f" WHERE {' AND '.join(conditions)}"
        score = f"-{fts}.rank" if matching else "0"
        sorts = query.get("sort", ())
        ordering = [
            f"json_extract(d.document, ?) {'DESC' if item['direction'] == 'desc' else 'ASC'}"
            for item in sorts
        ]
        if matching and not ordering:
            ordering.append("score DESC")
        ordering.append("d.id ASC")
        sort_values = [_path(item["field"]) for item in sorts]
        marker = uuid4().hex if matching and query.get("highlight") else ""
        snippet = f", snippet({fts}, 0, ?, ?, ' ... ', 24) AS snippet" if marker else ""
        snippet_values = [f"{marker}[", f"{marker}]"] if marker else []
        facets: dict[str, list[FacetCount]] = {}
        async with self.database.transaction() as connection:
            rows = await connection.query(
                f"SELECT d.id, d.document, {score} AS score{snippet} {source} "
                f"ORDER BY {', '.join(ordering)} LIMIT ? OFFSET ?",
                (*snippet_values, *values, *sort_values, per_page, offset),
            )
            total = await connection.query(f"SELECT count(*) AS total {source}", values)
            for field in dict.fromkeys(query.get("facets", ())):
                buckets = await connection.query(
                    "SELECT CASE json_type(bucket) WHEN 'text' THEN json_extract(bucket, '$') "
                    f"ELSE bucket END AS value, count(*) AS count FROM (SELECT d.document -> ? AS bucket {source}) "
                    "WHERE bucket IS NOT NULL AND bucket != 'null' GROUP BY value ORDER BY count DESC, value ASC LIMIT 100",
                    (_path(field), *values),
                )
                facets[field] = [
                    {"value": row["value"], "count": row["count"]}
                    for row in buckets.rows
                ]
        hits: list[SearchHit] = []
        for row in rows.rows:
            hit: SearchHit = {
                "id": row["id"],
                "score": row["score"],
                "document": json.loads(row["document"]),
            }
            if marker and row.get("snippet") is not None:
                highlighted = escape(row["snippet"], quote=False)
                hit["highlights"] = {
                    "_content": [
                        highlighted.replace(f"{marker}[", "<em>").replace(
                            f"{marker}]", "</em>"
                        )
                    ]
                }
            hits.append(hit)
        result: SearchResult = {
            "hits": hits,
            "total": total.rows[0]["total"],
            "page": page,
            "perPage": per_page,
            "processingTimeMs": (monotonic_ns() - start) // 1_000_000,
        }
        if facets:
            result["facets"] = facets
        return result

    @_tracked("suggest")
    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]:
        """Return labels from indexed prefix matches with preferred fields first."""
        options = options or {}
        limit = _integer(options.get("limit", 10), 0, "limit")
        if not query.strip() or limit == 0:
            return []
        docs_name, fts_name = _tables(name)
        docs, fts = identifier(docs_name), identifier(fts_name)
        requested = options.get("fields")
        if requested is None:
            labels = "WHERE field.type = 'text' AND field.key <> 'id' ORDER BY field.id"
            params: tuple[str, ...] = ()
        else:
            labels = "JOIN json_each(?) AS preferred ON preferred.value = field.key WHERE field.type = 'text' ORDER BY preferred.key"
            params = (_json(requested),)
        rows = await self.database.query(
            f"SELECT (SELECT field.value FROM json_each(d.document) AS field {labels} LIMIT 1) AS text, "
            f"-{fts}.rank AS score FROM {fts} JOIN {docs} AS d ON d.rowid = {fts}.rowid "
            f"WHERE {fts} MATCH ? AND text IS NOT NULL ORDER BY score DESC, d.id ASC LIMIT ?",
            (*params, _match(query), limit),
        )
        return [{"text": row["text"], "score": row["score"]} for row in rows.rows]
