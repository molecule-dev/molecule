"""PostgreSQL full-text search over the bonded database pool."""

import json
import re
from collections.abc import Sequence
from html import escape
from time import monotonic_ns
from uuid import uuid4

from asyncpg import PostgresError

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

_SORT_CASTS = {
    "number": "::double precision",
    "date": "::timestamptz",
    "boolean": "::boolean",
}


def _sanitize(name: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_]", "_", name)


def _tsquery(text: str) -> str:
    escaped = [token.replace("\\", "\\\\").replace("'", "''") for token in text.split()]
    return " & ".join(f"'{token}':*" for token in escaped)


def _content(document: Document) -> str:
    parts = []
    for value in document.values():
        if isinstance(value, str):
            parts.append(value)
        elif isinstance(value, list):
            parts.append(" ".join(item for item in value if isinstance(item, str)))
    return " ".join(parts)


class PostgreSQLSearch:
    """Use PostgreSQL vectors for search, suggestions, facets, and highlighting."""

    def __init__(
        self,
        database: Database,
        *,
        search_config: str = "english",
        table_prefix: str = "search_",
        use_gin_index: bool = True,
    ) -> None:
        self.database = database
        self.search_config = search_config
        self.table_prefix = table_prefix
        self.use_gin_index = use_gin_index
        self.metadata = _sanitize(f"{table_prefix}schema_meta")

    def _table(self, name: str) -> str:
        return _sanitize(f"{self.table_prefix}{name}")

    async def create_index(self, name: str, schema: IndexSchema | None = None) -> None:
        """Ensure the index and metadata exist, including pre-content-column indexes."""
        table_name = self._table(name)
        table = identifier(table_name)
        async with self.database.transaction() as connection:
            # Concurrent CREATE IF NOT EXISTS statements can collide in the catalog.
            await connection.query(
                "SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))",
                (self.metadata,),
            )
            await connection.query(
                f"CREATE TABLE IF NOT EXISTS {table} (id TEXT PRIMARY KEY, "
                "document JSONB NOT NULL, search_vector TSVECTOR, content TEXT NOT NULL DEFAULT '')"
            )
            await connection.query(
                f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''"
            )
            if self.use_gin_index:
                await connection.query(
                    f"CREATE INDEX IF NOT EXISTS {identifier('idx_' + table_name + '_search')} "
                    f"ON {table} USING GIN(search_vector)"
                )
            await connection.query(
                f"CREATE INDEX IF NOT EXISTS {identifier('idx_' + table_name + '_document')} "
                f"ON {table} USING GIN(document)"
            )
            if schema and schema["fields"]:
                metadata = identifier(self.metadata)
                await connection.query(
                    f"CREATE TABLE IF NOT EXISTS {metadata} (table_name TEXT PRIMARY KEY, fields JSONB NOT NULL)"
                )
                await connection.query(
                    f"INSERT INTO {metadata} (table_name, fields) VALUES ($1, $2) "
                    "ON CONFLICT (table_name) DO UPDATE SET fields = excluded.fields",
                    (table_name, schema["fields"]),
                )

    async def _has_metadata(self) -> bool:
        result = await self.database.query(
            "SELECT to_regclass($1) IS NOT NULL AS present",
            (identifier(self.metadata),),
        )
        return result.rows[0]["present"]

    async def delete_index(self, name: str) -> None:
        """Remove an index and its persisted field types."""
        table = self._table(name)
        async with self.database.transaction() as connection:
            await connection.query(
                "SELECT pg_advisory_xact_lock(hashtext(current_schema()), hashtext($1))",
                (self.metadata,),
            )
            await connection.query(f"DROP TABLE IF EXISTS {identifier(table)}")
            if await self._has_metadata():
                await connection.query(
                    f"DELETE FROM {identifier(self.metadata)} WHERE table_name = $1",
                    (table,),
                )

    def _insert_sql(self, name: str, selection: str) -> str:
        return (
            f"INSERT INTO {identifier(self._table(name))} (id, document, search_vector, content) "
            f"{selection} ON CONFLICT (id) DO UPDATE SET document = excluded.document, "
            "search_vector = excluded.search_vector, content = excluded.content"
        )

    async def index(self, name: str, id: str, document: Document) -> None:
        """Replace a single document and its search vector atomically."""
        await self.database.query(
            self._insert_sql(
                name, "VALUES ($1, $2, to_tsvector($3::text::regconfig, $4), $4)"
            ),
            (id, document, self.search_config, _content(document)),
        )

    async def bulk_index(
        self, name: str, documents: Sequence[IndexDocument]
    ) -> BulkIndexResult:
        """Write whole batches first, preserving per-document results on failure."""
        result: BulkIndexResult = {"indexed": 0, "failed": 0, "errors": {}}
        if not documents:
            return result
        async with self.database.transaction():
            try:
                async with self.database.transaction() as connection:
                    await connection.query(
                        self._insert_sql(
                            name,
                            "SELECT id, data::jsonb, to_tsvector($4::text::regconfig, content), content "
                            "FROM unnest($1::text[], $2::text[], $3::text[]) AS batch(id, data, content)",
                        ),
                        (
                            [item["id"] for item in documents],
                            [
                                json.dumps(item["document"], allow_nan=False)
                                for item in documents
                            ],
                            [_content(item["document"]) for item in documents],
                            self.search_config,
                        ),
                    )
                result["indexed"] = len(documents)
            except (PostgresError, TypeError, ValueError):
                for item in documents:
                    try:
                        async with self.database.transaction():
                            await self.index(name, item["id"], item["document"])
                    except (PostgresError, TypeError, ValueError) as error:
                        result["failed"] += 1
                        result["errors"][item["id"]] = type(error).__name__
                    else:
                        result["indexed"] += 1
        return result

    async def _field_types(self, name: str) -> dict[str, str]:
        if not await self._has_metadata():
            return {}
        result = await self.database.query(
            f"SELECT fields FROM {identifier(self.metadata)} WHERE table_name = $1",
            (self._table(name),),
        )
        return result.rows[0]["fields"] if result.rows else {}

    async def search(self, name: str, query: SearchQuery) -> SearchResult:
        """Evaluate prefix terms, text-equality filters, typed sorting and facets."""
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
        source = f"FROM {identifier(self._table(name))}"
        terms = _tsquery(query["text"])
        predicates = []
        values: list[object] = []
        expression = "to_tsquery($1::text::regconfig, $2)"
        if terms:
            predicates.append(f"search_vector @@ {expression}")
            values.extend((self.search_config, terms))
        for field, value in query.get("filters", {}).items():
            param = len(values) + 1
            predicates.append(
                f"(document->>${param}::text) = (${param + 1}::jsonb #>> '{{}}')"
            )
            values.extend((field, value))
        if predicates:
            source += f" WHERE {' AND '.join(predicates)}"
        score = f"ts_rank(search_vector, {expression})" if terms else "0"
        params = values.copy()
        marker = uuid4().hex if terms and query.get("highlight") else ""
        select = ""
        if marker:
            params.append(f"StartSel={marker}[, StopSel={marker}]")
            select = f", ts_headline($1::text::regconfig, content, {expression}, ${len(params)}) AS snippet"
        sorts = query.get("sort", ())
        ordering = []
        if sorts:
            field_types = await self._field_types(name)
            for entry in sorts:
                field = entry["field"]
                params.append(field)
                cast = _SORT_CASTS.get(field_types.get(field, ""), "")
                direction = "ASC" if entry["direction"] == "asc" else "DESC"
                ordering.append(f"(document->>${len(params)}::text){cast} {direction}")
        elif terms:
            ordering.append("score DESC")
        ordering.append("id ASC")
        rows = await self.database.query(
            f"SELECT id, document, {score} AS score{select} {source} ORDER BY {', '.join(ordering)} "
            f"LIMIT ${len(params) + 1} OFFSET ${len(params) + 2}",
            (*params, per_page, (page - 1) * per_page),
        )
        count = await self.database.query(f"SELECT count(*) AS total {source}", values)
        facets: dict[str, list[FacetCount]] = {}
        for field in dict.fromkeys(query.get("facets", ())):
            buckets = await self.database.query(
                f"SELECT document->>${len(values) + 1}::text AS value, count(*) AS count {source} "
                "GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 100",
                (*values, field),
            )
            facets[field] = [
                {"value": row["value"], "count": row["count"]}
                for row in buckets.rows
                if row["value"] is not None
            ]
        hits: list[SearchHit] = []
        for row in rows.rows:
            hit: SearchHit = {
                "id": row["id"],
                "score": row["score"],
                "document": row["document"],
            }
            if marker and row.get("snippet"):
                safe = escape(row["snippet"], quote=False)
                safe = safe.replace(f"{marker}[", "<em>").replace(f"{marker}]", "</em>")
                hit["highlights"] = {"_content": [safe]}
            hits.append(hit)
        result: SearchResult = {
            "hits": hits,
            "total": count.rows[0]["total"],
            "page": page,
            "perPage": per_page,
            "processingTimeMs": (monotonic_ns() - start) // 1_000_000,
        }
        if facets:
            result["facets"] = facets
        return result

    async def delete(self, name: str, id: str) -> None:
        """Remove a single indexed document."""
        await self.database.query(
            f"DELETE FROM {identifier(self._table(name))} WHERE id = $1", (id,)
        )

    async def suggest(
        self, name: str, query: str, options: SuggestOptions | None = None
    ) -> list[Suggestion]:
        """Return the first eligible text value from each prefix match."""
        if not query.strip():
            return []
        limit = (options or {}).get("limit", 10)
        result = await self.search(name, {"text": query, "perPage": limit})
        return [
            {
                "text": next(
                    (
                        value
                        for key, value in hit["document"].items()
                        if key != "id" and isinstance(value, str)
                    ),
                    "",
                ),
                "score": hit["score"],
            }
            for hit in result["hits"]
        ]

    async def get_document(self, name: str, id: str) -> Document | None:
        """Read an indexed document by its unique identifier."""
        result = await self.database.query(
            f"SELECT document FROM {identifier(self._table(name))} WHERE id = $1", (id,)
        )
        return result.rows[0]["document"] if result.rows else None
