"""Bound SQL statements for aggregate and time-series reporting."""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime

from molecule_api.reporting import AggregateQuery, Filter, Measure, TimeSeriesQuery

_INTERVALS = {"hour", "day", "week", "month", "year"}
_OPERATORS = {
    "eq": "=",
    "neq": "!=",
    "gt": ">",
    "gte": ">=",
    "lt": "<",
    "lte": "<=",
    "like": "LIKE",
}
_MEASURES = {"count": "COUNT", "sum": "SUM", "avg": "AVG", "min": "MIN", "max": "MAX"}


@dataclass(frozen=True)
class BuiltQuery:
    sql: str
    params: tuple[object, ...]


def sanitize_identifier(name: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_]", "_", name)


def _quoted(name: str) -> str:
    return f'"{sanitize_identifier(name)}"'


def _measure(measure: Measure) -> tuple[str, str]:
    field = measure["field"]
    function = measure["function"]
    alias = measure.get("alias", f"{field}_{function}")
    if field == "*":
        return "COUNT(*)", alias
    if function == "countDistinct":
        return f"COUNT(DISTINCT {_quoted(field)})", alias
    if function not in _MEASURES:
        raise ValueError(f"Unsupported aggregate function {function!r}")
    return f"{_MEASURES[function]}({_quoted(field)})", alias


def build_measure_expression(measure: Measure) -> str:
    expression, alias = _measure(measure)
    return f"{expression} AS {_quoted(alias)}"


def build_measure_alias_map(measures: Sequence[Measure]) -> dict[str, str]:
    return {alias: expression for expression, alias in map(_measure, measures)}


def _bind(params: list[object], value: object, offset: int = 1) -> str:
    params.append(value)
    return f"${offset + len(params) - 1}"


def build_filter_clause(
    filters: Sequence[Filter],
    param_offset: int = 1,
    alias_map: Mapping[str, str] | None = None,
) -> tuple[str, tuple[object, ...], int]:
    conditions: list[str] = []
    params: list[object] = []
    aliases = alias_map or {}
    for filter_ in filters:
        field = filter_["field"]
        column = aliases.get(field, _quoted(field))
        operator = filter_["operator"]
        value = filter_["value"]
        if operator in _OPERATORS:
            conditions.append(
                f"{column} {_OPERATORS[operator]} {_bind(params, value, param_offset)}"
            )
        elif operator in {"in", "notIn", "between"}:
            if not isinstance(value, (list, tuple)):
                raise TypeError(f"Filter {operator!r} expects an array of values")
            if operator == "between":
                if len(value) != 2:
                    raise ValueError("A between filter needs two bounds")
                lower, upper = (_bind(params, item, param_offset) for item in value)
                conditions.append(f"{column} BETWEEN {lower} AND {upper}")
            elif value:
                placeholders = ", ".join(
                    _bind(params, item, param_offset) for item in value
                )
                comparison = "IN" if operator == "in" else "NOT IN"
                conditions.append(f"{column} {comparison} ({placeholders})")
            else:
                conditions.append("FALSE" if operator == "in" else "TRUE")
        else:
            raise ValueError(f"Unsupported filter operator: {operator!r}")
    return " AND ".join(conditions), tuple(params), param_offset + len(params)


def _aggregate(
    query: AggregateQuery, *, count: bool, max_rows: int = 10_000
) -> BuiltQuery:
    dimensions = [_quoted(name) for name in query.get("dimensions", [])]
    measures = query["measures"]
    params: list[object] = []
    table = _quoted(query["table"])
    if count and not dimensions:
        sql = f'SELECT COUNT(*) AS "total" FROM {table}'
    else:
        columns = [
            *dimensions,
            *(build_measure_expression(measure) for measure in measures),
        ]
        if not columns:
            raise ValueError("An aggregate query needs a measure or a dimension")
        sql = f"SELECT {', '.join(columns)} FROM {table}"

    filters, values, position = build_filter_clause(query.get("filters", []))
    if filters:
        sql += f" WHERE {filters}"
        params.extend(values)
    if dimensions:
        sql += " GROUP BY " + ", ".join(dimensions)
    if not count or dimensions:
        having, values, _ = build_filter_clause(
            query.get("having", []), position, build_measure_alias_map(measures)
        )
        if having:
            sql += f" HAVING {having}"
            params.extend(values)
    if count:
        if dimensions:
            sql = f'SELECT COUNT(*) AS "total" FROM ({sql}) AS _counted'
        return BuiltQuery(sql, tuple(params))
    order_by = ", ".join(
        f"{_quoted(order['field'])} {'ASC' if order['direction'] == 'asc' else 'DESC'}"
        for order in query.get("orderBy", [])
    )
    if order_by:
        sql += f" ORDER BY {order_by}"
    limit = query.get("limit", max_rows)
    if type(limit) is not int or limit < 0:
        raise ValueError("A report row limit must be a nonnegative integer")
    sql += f" LIMIT {_bind(params, limit)}"
    return BuiltQuery(sql, tuple(params))


def build_aggregate_sql(query: AggregateQuery, max_rows: int = 10_000) -> BuiltQuery:
    return _aggregate(query, count=False, max_rows=max_rows)


def build_aggregate_count_sql(query: AggregateQuery) -> BuiltQuery:
    return _aggregate(query, count=True)


def _bucket(date_field: str, interval: str, sqlite: bool) -> str:
    if interval not in _INTERVALS:
        raise ValueError(f"Invalid time-series interval: {interval!r}")
    if not sqlite:
        return f"date_trunc('{interval}', {date_field})"
    formats = {
        "hour": "%Y-%m-%dT%H:00:00.000Z",
        "day": "%Y-%m-%dT00:00:00.000Z",
        "month": "%Y-%m-01T00:00:00.000Z",
        "year": "%Y-01-01T00:00:00.000Z",
    }
    if interval == "week":
        return f"strftime('{formats['day']}', {date_field}, '-6 days', 'weekday 1')"
    return f"strftime('{formats[interval]}', {date_field})"


def _bound_date(value: datetime | str) -> datetime:
    date = datetime.fromisoformat(value) if isinstance(value, str) else value
    return date.replace(tzinfo=UTC) if date.tzinfo is None else date.astimezone(UTC)


def build_time_series_sql(
    query: TimeSeriesQuery, *, sqlite: bool = False
) -> BuiltQuery:
    field = _quoted(query["dateField"])
    expression = _bucket(field, query["interval"], sqlite)
    columns = [
        f'{expression} AS "date"',
        *(build_measure_expression(measure) for measure in query["measures"]),
    ]
    sql = f"SELECT {', '.join(columns)} FROM {_quoted(query['table'])}"
    filters, values, _ = build_filter_clause(query.get("filters", []))
    clauses = [filters] if filters else []
    params = list(values)
    for value, comparison in (
        (query.get("startDate"), ">="),
        (query.get("endDate"), "<="),
    ):
        if value is None:
            continue
        date = _bound_date(value)
        parameter = _bind(params, date.isoformat() if sqlite else date)
        left = f"julianday({field})" if sqlite else field
        right = f"julianday({parameter})" if sqlite else parameter
        clauses.append(f"{left} {comparison} {right}")
    if clauses:
        sql += f" WHERE {' AND '.join(clauses)}"
    sql += f" GROUP BY {expression} ORDER BY {expression} ASC"
    return BuiltQuery(sql, tuple(params))
