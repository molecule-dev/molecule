"""Database contracts and provider-independent data access."""

import json
import re
from collections.abc import Mapping, Sequence
from contextlib import AbstractAsyncContextManager, suppress
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from ssl import SSLContext
from typing import (
    Any,
    Literal,
    NotRequired,
    Protocol,
    TypedDict,
    cast,
    runtime_checkable,
)

Row = dict[str, Any]
Values = Sequence[Any]
type Ordering = str | Sequence[str | tuple[str, bool]]
type WhereOperator = Literal[
    "=",
    "!=",
    ">",
    "<",
    ">=",
    "<=",
    "in",
    "not_in",
    "like",
    "ilike",
    "is_null",
    "is_not_null",
]
type SqlFeature = Literal[
    "fk-referential-action", "partial-index", "unique-partial-index"
]
type SqlSupport = Literal["native", "translated", "unsupported"]


class SqlCapability(TypedDict):
    support: SqlSupport
    note: NotRequired[str]


type SqlCapabilities = Mapping[SqlFeature, SqlCapability]

POSTGRESQL_SQL_CAPABILITIES: SqlCapabilities = {
    "fk-referential-action": {
        "support": "native",
        "note": "PostgreSQL applies the migration as written and enforces its referential actions.",
    },
    "partial-index": {
        "support": "native",
        "note": "The bond applies PostgreSQL partial indexes as written.",
    },
    "unique-partial-index": {
        "support": "native",
        "note": "PostgreSQL enforces uniqueness only on rows that match the predicate.",
    },
}


class SqlRequirement(TypedDict):
    feature: SqlFeature
    detail: str
    statement: str
    source: NotRequired[str]


class SqlCompatibilityIssue(SqlRequirement):
    kind: Literal["unsupported", "missing-capability"]
    message: str


class SqlCompatibilityOptions(TypedDict, total=False):
    provider: str
    source: str


@dataclass(frozen=True)
class DatabaseConfig:
    """Explicit connection settings with credential material omitted from repr."""

    host: str | None = None
    port: int | None = None
    database: str | None = None
    user: str | None = None
    password: str | None = dataclass_field(default=None, repr=False)
    connection_string: str | None = dataclass_field(default=None, repr=False)
    max_size: int = 10
    min_size: int = 0
    connection_timeout_millis: float = 10_000
    idle_timeout_millis: float = 30_000
    tls: SSLContext | bool | None = dataclass_field(default=None, repr=False)


class WhereCondition(TypedDict):
    field: str
    operator: WhereOperator
    value: NotRequired[object]


class OrderBy(TypedDict):
    field: str
    direction: Literal["asc", "desc"]


class FindManyOptions(TypedDict, total=False):
    where: Sequence[WhereCondition]
    order_by: Sequence[OrderBy]
    orderBy: Sequence[OrderBy]
    limit: int
    offset: int
    select: Sequence[str]


def validate_where_conditions(where: object, *, required: bool = False) -> None:
    if not isinstance(where, (list, tuple)):
        raise TypeError(
            "where requires a sequence of field, operator and value mappings"
        )
    if required and not where:
        raise ValueError("A bulk mutation requires at least one WHERE condition")
    for condition in where:
        if not isinstance(condition, Mapping):
            raise TypeError(
                "A WHERE condition requires a field, operator and value mapping"
            )
        name, operator = condition.get("field"), condition.get("operator")
        if not isinstance(name, str) or not name:
            raise TypeError("A WHERE condition requires a column name")
        if not isinstance(operator, str) or not operator:
            raise TypeError("A WHERE condition requires an operator")


def normalize_find_many_options(options: FindManyOptions) -> FindManyOptions:
    if (
        not isinstance(options, Mapping)
        or options.keys() - FindManyOptions.__annotations__.keys()
    ):
        raise TypeError(
            "find_many accepts an options mapping with where, order_by, limit, offset, or select"
        )
    if "orderBy" in options:
        if "order_by" in options:
            raise TypeError("Specify order_by or orderBy once.")
        options = cast(FindManyOptions, dict(options))
        options["order_by"] = options.pop("orderBy")
    validate_where_conditions(options.get("where", ()))
    if "order_by" in options:
        order = options["order_by"]
        if not isinstance(order, (list, tuple)):
            raise TypeError("order_by requires a sequence of field and direction pairs")
        for entry in order:
            if (
                not isinstance(entry, Mapping)
                or not isinstance(name := entry.get("field"), str)
                or not name
                or entry.get("direction") not in ("asc", "desc")
            ):
                raise TypeError(
                    "order_by requires a field and an asc or desc direction"
                )
    if "select" in options:
        columns = options["select"]
        if not isinstance(columns, (list, tuple)) or any(
            not isinstance(column, str) or not column for column in columns
        ):
            raise TypeError("select requires a sequence of column names")
    return options


@dataclass(frozen=True)
class Field:
    """A returned column and optional provider type metadata."""

    name: str
    data_type_id: int | None = None
    data_type: str | None = None


@dataclass(frozen=True)
class QueryResult:
    """Normalized rows, affected row count, and optional column metadata."""

    rows: list[Row]
    row_count: int | None
    fields: tuple[Field, ...] = ()


@dataclass(frozen=True)
class MutationResult:
    data: Row | None
    affected: int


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
    if not isinstance(name, str) or not re.fullmatch(pattern, name):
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

    async def _query_rows(self, sql: str, values: Values) -> QueryResult:
        result = await self.database.query(sql, values)
        json_columns = [field.name for field in result.fields if field.data_type == "JSON"]
        for row in result.rows:
            for name in json_columns:
                if isinstance(value := row.get(name), str):
                    with suppress(json.JSONDecodeError):
                        row[name] = json.loads(value)
        return result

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

    async def find_by_id(self, table: str, id: str | int) -> Row | None:
        """Return the record with the given primary key."""
        return await self.find_one(table, id=id)

    async def find_one(
        self, table: str, *where: Sequence[WhereCondition], **filters: object
    ) -> Row | None:
        """Return the first resource that satisfies the conditions and equality filters."""
        result = await self._find(
            table, filters, limit=1, conditions=self._argument(where, ())
        )
        return result.rows[0] if result.rows else None

    async def find_one_for_update(self, table: str, **filters: object) -> Row | None:
        """Lock a parent row until the surrounding transaction finishes."""
        result = await self._find(table, filters, limit=1, for_update=True)
        return result.rows[0] if result.rows else None

    async def find_many(
        self,
        table: str,
        *query: FindManyOptions,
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
        shape = normalize_find_many_options(self._argument(query, {}))
        if query:
            limit = self._nonnegative_integer(shape.get("limit", 10_000), "limit")
            limit = min(limit, 10_000)
            offset = self._nonnegative_integer(shape.get("offset", offset), "offset")
        if "order_by" in shape:
            order_by = [
                (entry["field"], entry["direction"] == "desc")
                for entry in shape["order_by"]
            ]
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
            conditions=shape.get("where", ()),
            select=shape.get("select"),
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
        conditions: Sequence[WhereCondition] = (),
        select: Sequence[str] | None = None,
    ) -> QueryResult:
        where, values = self._where(filters)
        where, values = self._append_conditions(where, values, conditions)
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
                columns.append(
                    f"{identifier(name, allow_hyphen=True)}{' DESC' if reverse else ''}"
                )
            order = " ORDER BY " + ", ".join(columns)
        pagination = ""
        if limit is not None:
            pagination = f" LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}"
            values = (*values, limit, offset)
        elif offset:
            raise ValueError("An offset requires a limit")
        lock = " FOR UPDATE" if for_update else ""
        projection = "*"
        if select is not None:
            if not isinstance(select, (list, tuple)) or not select:
                raise TypeError("select requires a non-empty sequence of column names")
            projection = ", ".join(
                identifier(name, allow_hyphen=True) for name in select
            )
        return await self._query_rows(
            f"SELECT {projection} FROM {identifier(table, allow_hyphen=True)}{where}{order}{pagination}{lock}",
            values,
        )

    async def create(
        self, table: str, fields: Mapping[str, object], *, unique: Sequence[str] = ()
    ) -> Row:
        """Insert a resource and return its database representation."""
        prepare_insert = getattr(self.database, "prepare_store_insert", None)
        if prepare_insert is not None:
            fields = await prepare_insert(table, fields)
        if isinstance(self.database, ReturnedMutations):
            return await self.database.insert_row(table, fields, unique)
        columns = ", ".join(identifier(field, allow_hyphen=True) for field in fields)
        parameters = ", ".join(f"${index}" for index in range(1, len(fields) + 1))
        conflict = ""
        if unique:
            target = ", ".join(map(identifier, unique))
            first = identifier(unique[0])
            # Keep the existing row and its identity on a concurrent insert.
            conflict = (
                f" ON CONFLICT ({target}) DO UPDATE SET {first} = excluded.{first}"
            )
        result = await self._query_rows(
            f"INSERT INTO {identifier(table, allow_hyphen=True)} "
            f"{f'({columns}) VALUES ({parameters})' if fields else 'DEFAULT VALUES'}{conflict} RETURNING *",
            tuple(fields.values()),
        )
        return result.rows[0]

    async def count(
        self, table: str, *conditions: Sequence[WhereCondition], **filters: object
    ) -> int:
        """Return the number of rows satisfying the conditions and equality filters."""
        where, values = self._where(filters)
        where, values = self._append_conditions(
            where, values, self._argument(conditions, ())
        )
        result = await self.database.query(
            f"SELECT COUNT(*) AS count FROM {identifier(table, allow_hyphen=True)}{where}",
            values,
        )
        return int(result.rows[0]["count"])

    async def update_by_id(
        self, table: str, id: str | int, data: Mapping[str, object]
    ) -> MutationResult:
        row = await self.update(table, data, id=id)
        return MutationResult(row, int(row is not None))

    async def update_many(
        self, table: str, where: Sequence[WhereCondition], data: Mapping[str, object]
    ) -> MutationResult:
        if not data:
            raise ValueError("An update requires columns to write")
        requirements, parameters = self._conditions(
            where, start=len(data), required=True
        )
        assignments = ", ".join(
            f"{identifier(field, allow_hyphen=True)} = ${index}"
            for index, field in enumerate(data, start=1)
        )
        result = await self.database.query(
            f"UPDATE {identifier(table, allow_hyphen=True)} SET {assignments} WHERE {requirements}",
            (*data.values(), *parameters),
        )
        return MutationResult(None, result.row_count or 0)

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
            f"{identifier(field, allow_hyphen=True)} = ${index}"
            for index, field in enumerate(fields, 1)
        )
        result = await self._query_rows(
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

    async def delete_by_id(self, table: str, id: str | int) -> MutationResult:
        return MutationResult(None, await self.delete(table, id=id))

    async def delete_many(
        self, table: str, where: Sequence[WhereCondition]
    ) -> MutationResult:
        requirements, parameters = self._conditions(where, required=True)
        result = await self.database.query(
            f"DELETE FROM {identifier(table, allow_hyphen=True)} WHERE {requirements}",
            parameters,
        )
        return MutationResult(None, result.row_count or 0)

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

    @staticmethod
    def _argument[T](args: tuple[T, ...], default: T) -> T:
        if len(args) > 1:
            raise TypeError("Pass one set of query options or conditions")
        return args[0] if args else default

    @staticmethod
    def _nonnegative_integer(value: object, name: str) -> int:
        if type(value) is not int or value < 0:
            raise ValueError(f"{name} must be a non-negative integer")
        return value

    def _append_conditions(
        self,
        clause: str,
        values: tuple[object, ...],
        conditions: Sequence[WhereCondition],
    ) -> tuple[str, tuple[object, ...]]:
        requirements, parameters = self._conditions(conditions, start=len(values))
        if requirements:
            clause += (" AND " if clause else " WHERE ") + requirements
        return clause, values + parameters

    @staticmethod
    def _conditions(
        where: Sequence[WhereCondition], *, start: int = 0, required: bool = False
    ) -> tuple[str, tuple[object, ...]]:
        validate_where_conditions(where, required=required)

        terms = []
        values: list[object] = []

        def bind(value: object) -> str:
            values.append(value)
            return f"${start + len(values)}"

        for condition in where:
            column = identifier(condition["field"], allow_hyphen=True)
            operator = condition.get("operator")
            value = condition.get("value")
            match operator:
                case "=" | "!=" | ">" | "<" | ">=" | "<=":
                    if isinstance(value, (list, tuple)):
                        raise TypeError(f"{operator} requires a single value")
                    terms.append(f"{column} {operator} {bind(value)}")
                case "in" | "not_in":
                    if not isinstance(value, (list, tuple)):
                        raise TypeError(f"{operator} requires a sequence of values")
                    if value:
                        sql = "IN" if operator == "in" else "NOT IN"
                        terms.append(f"{column} {sql} ({', '.join(map(bind, value))})")
                    else:
                        terms.append("1 = 0" if operator == "in" else "1 = 1")
                case "like" | "ilike":
                    if not isinstance(value, str):
                        raise TypeError(f"{operator} requires a string")
                    pattern = value
                    if operator == "ilike":
                        literal = re.sub(
                            r"[%_\\]", lambda match: "\\" + match[0], value
                        )
                        pattern = f"%{literal}%"
                    operand, escape = bind(pattern), bind("\\")
                    terms.append(
                        f"LOWER({column}) LIKE LOWER({operand}) ESCAPE {escape}"
                    )
                case "is_null" | "is_not_null":
                    terms.append(
                        f"{column} IS {'NOT ' if operator == 'is_not_null' else ''}NULL"
                    )
                case _:
                    raise ValueError(f"Unsupported WHERE operator: {operator!r}")
        return " AND ".join(terms), tuple(values)
