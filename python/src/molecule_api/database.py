"""Database contracts and provider-independent data access."""

import json
import re
from collections.abc import Mapping, Sequence
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from typing import Any, Protocol, TypedDict, runtime_checkable

Row = dict[str, Any]
Values = Sequence[Any]
type Ordering = str | Sequence[str | tuple[str, bool]]


@dataclass(frozen=True)
class Field:
    """A returned column and optional provider type identifier."""

    name: str
    data_type_id: int | None = None


@dataclass(frozen=True)
class QueryResult:
    """Normalized rows, affected row count, and optional column metadata."""

    rows: list[Row]
    row_count: int | None
    fields: tuple[Field, ...] = ()


class PoolStatistics(TypedDict):
    total: int
    idle: int
    waiting: int


class Connection(Protocol):
    """Queries over a single leased connection."""

    async def query(self, text: str, values: Values = ()) -> QueryResult: ...


@runtime_checkable
class Database(Protocol):
    """Swappable pool contract using Molecule's numbered SQL placeholders."""

    async def open(self) -> None: ...
    async def close(self) -> None: ...
    async def query(self, text: str, values: Values = ()) -> QueryResult: ...
    def connect(self) -> AbstractAsyncContextManager[Connection]: ...
    def transaction(self) -> AbstractAsyncContextManager[Connection]: ...
    async def migrate(self, scripts: Sequence[str]) -> None: ...


def identifier(name: str, *, allow_hyphen: bool = False) -> str:
    """Quote a resource identifier after validating the supported identifier shape."""
    pattern = r"[A-Za-z_][A-Za-z_0-9-]*" if allow_hyphen else r"[A-Za-z_][A-Za-z_0-9]*"
    if not re.fullmatch(pattern, name):
        raise ValueError(f"Invalid database identifier {name!r}")
    return f'"{name}"'


def json_object(value: object) -> dict:
    """Normalize JSON object columns across database drivers and old text schemas."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


@runtime_checkable
class ReturnedMutations(Protocol):
    """Provider-specific rows for databases without DML RETURNING."""

    async def insert_row(
        self, table: str, fields: Mapping[str, object], unique: Sequence[str]
    ) -> Row: ...
    async def update_row(
        self, table: str, fields: Mapping[str, object], filters: Mapping[str, object]
    ) -> Row | None: ...


class DataStore:
    """Read and mutate resource rows without coupling callers to a SQL driver."""

    def __init__(self, database: Database) -> None:
        self.database = database

    def transaction(self) -> AbstractAsyncContextManager[Connection]:
        """Group store operations atomically on one bonded connection."""
        return self.database.transaction()

    async def lock_key(self, key: str) -> None:
        """Serialize a logical write inside a transaction before matching rows exist."""
        if getattr(self.database, "provider", None) == "postgresql":
            await self.database.query(
                "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", (key,)
            )
        # SQLite's write transaction already holds the required lock.

    async def find_one(self, table: str, **filters: object) -> Row | None:
        """Return the first resource that satisfies the equality filters."""
        result = await self._find(table, filters, limit=1)
        return result.rows[0] if result.rows else None

    async def find_one_for_update(self, table: str, **filters: object) -> Row | None:
        """Lock a parent row until the surrounding transaction finishes."""
        result = await self._find(table, filters, limit=1, for_update=True)
        return result.rows[0] if result.rows else None

    async def find_many(
        self,
        table: str,
        *,
        order_by: Ordering | None = None,
        descending: bool = False,
        limit: int | None = 100,
        offset: int = 0,
        before: Mapping[str, object] | None = None,
        after: Mapping[str, object] | None = None,
        at_or_after: Mapping[str, object] | None = None,
        present: Sequence[str] = (),
        **filters: object,
    ) -> list[Row]:
        """List resources with parameterized filters and optional pagination."""
        result = await self._find(
            table,
            filters,
            order_by=order_by,
            descending=descending,
            limit=limit,
            offset=offset,
            before=before,
            after=after,
            at_or_after=at_or_after,
            present=present,
        )
        return result.rows

    async def _find(
        self,
        table: str,
        filters: Mapping[str, object],
        *,
        limit: int | None,
        offset: int = 0,
        order_by: Ordering | None = None,
        descending: bool = False,
        before: Mapping[str, object] | None = None,
        after: Mapping[str, object] | None = None,
        at_or_after: Mapping[str, object] | None = None,
        present: Sequence[str] = (),
        for_update: bool = False,
    ) -> QueryResult:
        where, values = self._where(filters)
        for field in present:
            where += f"{' AND' if where else ' WHERE'} {identifier(field)} IS NOT NULL"
        for operator, boundaries in (("<", before), (">", after), (">=", at_or_after)):
            for name, value in (boundaries or {}).items():
                values = (*values, value)
                where += f"{' AND' if where else ' WHERE'} {identifier(name)} {operator} ${len(values)}"
        order = ""
        if order_by:
            terms = (order_by,) if isinstance(order_by, str) else order_by
            columns = []
            for term in terms:
                name, reverse = (term, descending) if isinstance(term, str) else term
                columns.append(f"{identifier(name)}{' DESC' if reverse else ''}")
            order = " ORDER BY " + ", ".join(columns)
        pagination = ""
        if limit is not None:
            pagination = f" LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}"
            values = (*values, limit, offset)
        elif offset:
            raise ValueError("An offset requires a limit")
        lock = " FOR UPDATE" if for_update else ""
        return await self.database.query(
            f"SELECT * FROM {identifier(table, allow_hyphen=True)}{where}{order}{pagination}{lock}",
            values,
        )

    async def create(
        self, table: str, fields: Mapping[str, object], *, unique: Sequence[str] = ()
    ) -> Row:
        """Insert a resource and return its database representation."""
        if isinstance(self.database, ReturnedMutations):
            return await self.database.insert_row(table, fields, unique)
        columns = ", ".join(map(identifier, fields))
        parameters = ", ".join(f"${index}" for index in range(1, len(fields) + 1))
        conflict = ""
        if unique:
            target = ", ".join(map(identifier, unique))
            first = identifier(unique[0])
            # Keep the existing row and its identity on a concurrent insert.
            conflict = (
                f" ON CONFLICT ({target}) DO UPDATE SET {first} = excluded.{first}"
            )
        result = await self.database.query(
            f"INSERT INTO {identifier(table, allow_hyphen=True)} ({columns}) VALUES ({parameters}){conflict} RETURNING *",
            tuple(fields.values()),
        )
        return result.rows[0]

    async def count(self, table: str, **filters: object) -> int:
        """Return the number of rows matching the same equality filters as find_many."""
        where, values = self._where(filters)
        result = await self.database.query(
            f"SELECT COUNT(*) AS count FROM {identifier(table, allow_hyphen=True)}{where}",
            values,
        )
        return int(result.rows[0]["count"])

    async def update(
        self, table: str, fields: Mapping[str, object], **filters: object
    ) -> Row | None:
        """Update a resource using explicit equality filters."""
        if not filters:
            raise ValueError("An update requires filters")
        if not fields:
            return await self.find_one(table, **filters)
        if isinstance(self.database, ReturnedMutations):
            return await self.database.update_row(table, fields, filters)
        where, values = self._where(filters, start=len(fields))
        assignments = ", ".join(
            f"{identifier(field)} = ${index}" for index, field in enumerate(fields, 1)
        )
        result = await self.database.query(
            f"UPDATE {identifier(table, allow_hyphen=True)} SET {assignments}{where} RETURNING *",
            (*fields.values(), *values),
        )
        return result.rows[0] if result.rows else None

    async def delete(self, table: str, **filters: object) -> int:
        """Delete matching resources and return the affected count."""
        if not filters:
            raise ValueError("A delete requires filters")
        where, values = self._where(filters)
        result = await self.database.query(
            f"DELETE FROM {identifier(table, allow_hyphen=True)}{where}", values
        )
        return result.row_count or 0

    async def delete_others(
        self, table: str, field: str, excluded: object, **filters: object
    ) -> int:
        """Delete matching resources except the resource with the given field value."""
        if not filters:
            raise ValueError("A delete requires filters")
        where, values = self._where(filters)
        result = await self.database.query(
            f"DELETE FROM {identifier(table, allow_hyphen=True)}{where} AND {identifier(field)} <> ${len(values) + 1}",
            (*values, excluded),
        )
        return result.row_count or 0

    @staticmethod
    def _where(
        filters: Mapping[str, object], *, start: int = 0
    ) -> tuple[str, tuple[object, ...]]:
        terms = []
        values = []
        for field, value in filters.items():
            column = identifier(field)
            if value is None:
                terms.append(f"{column} IS NULL")
            else:
                values.append(value)
                terms.append(f"{column} = ${start + len(values)}")
        return (f" WHERE {' AND '.join(terms)}" if terms else "", tuple(values))
