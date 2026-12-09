"""Account-owned time series, atomic ingestion, and UTC aggregation."""

import json
from datetime import UTC, datetime
from functools import partial
from itertools import batched
from math import isfinite
from typing import Annotated, Literal, TypedDict, cast

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    Field,
    StringConstraints,
    field_validator,
)
from pydantic_core import PydanticCustomError

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.request_validation import (
    coerce_numeric_query,
    validate_body,
    validate_query,
)
from molecule_api.session import Sessions, resource_id
from molecule_api.validation import validate_utf16_limit

type BucketSize = Literal["5min", "hour", "day"]
type Granularity = Literal["raw", "5min", "hour", "day"]
GRANULARITIES = ("raw", "5min", "hour", "day")
_TABLE = "readings"
_FIELDS = (
    "owner_id",
    "sensor_id",
    "metric",
    "value",
    "unit",
    "recorded_at",
    "metadata",
)
_SECONDS = {"5min": 300, "hour": 3600, "day": 86400}
_SOURCE_UTC = "(recorded_at AT TIME ZONE 'UTC')"
_PG_BUCKETS = {
    "5min": f"(date_trunc('minute', {_SOURCE_UTC}) - (EXTRACT(MINUTE FROM {_SOURCE_UTC})::int % 5) * INTERVAL '1 minute') AT TIME ZONE 'UTC'",
    "hour": f"date_trunc('hour', {_SOURCE_UTC}) AT TIME ZONE 'UTC'",
    "day": f"date_trunc('day', {_SOURCE_UTC}) AT TIME ZONE 'UTC'",
}


class ReadingRow(TypedDict):
    id: str
    owner_id: str
    sensor_id: str
    metric: str
    value: float | None
    unit: str | None
    recorded_at: datetime
    metadata: object


class ReadingPoint(TypedDict):
    recorded_at: str
    value: float | None
    metric: str
    sensor_id: str
    unit: str | None


class AggregatedPoint(TypedDict):
    bucket_at: str
    metric: str
    sensor_id: str
    min: float | None
    max: float | None
    avg: float | None
    sum: float | None
    count: int


def _stamp(value: str | datetime) -> datetime:
    timestamp = datetime.fromisoformat(value) if isinstance(value, str) else value
    timestamp = timestamp.replace(tzinfo=timestamp.tzinfo or UTC).astimezone(UTC)
    return timestamp.replace(microsecond=timestamp.microsecond // 1000 * 1000)


def _wire_timestamp(value: str | datetime) -> str:
    return _stamp(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _number(value: float | str | None) -> float | None:
    try:
        amount = float(value) if value is not None else None
    except (ValueError, OverflowError):
        return None
    return amount if amount is not None and isfinite(amount) else None


def _validated_timestamp(value: str | None) -> str | None:
    if value is not None:
        try:
            _stamp(value)
        except (OverflowError, ValueError):
            raise ValueError("Expected an ISO timestamp") from None
    return value


def _required_when_present(value: object, *, expected: str) -> object:
    if value is None:
        raise PydanticCustomError(
            "invalid_type", f"Invalid input: expected {expected}, received null"
        )
    return value


class ReadingInput(BaseModel):
    sensor_id: Annotated[
        str,
        StringConstraints(min_length=1, max_length=120),
        AfterValidator(partial(validate_utf16_limit, maximum=120)),
    ]
    metric: Annotated[
        str,
        StringConstraints(min_length=1, max_length=80),
        AfterValidator(partial(validate_utf16_limit, maximum=80)),
    ]
    value: Annotated[float, Field(strict=True, allow_inf_nan=False)]
    unit: (
        Annotated[
            str,
            StringConstraints(max_length=40),
            AfterValidator(partial(validate_utf16_limit, maximum=40)),
        ]
        | None
    ) = None
    recorded_at: Annotated[
        str | None, BeforeValidator(partial(_required_when_present, expected="string"))
    ] = None
    metadata: Annotated[
        dict[str, object] | None,
        BeforeValidator(partial(_required_when_present, expected="record")),
    ] = None

    _valid_date = field_validator("recorded_at")(_validated_timestamp)


class BulkReadingInput(BaseModel):
    readings: Annotated[list[ReadingInput], Field(min_length=1, max_length=10_000)]


class ReadingQuery(BaseModel):
    sensor_id: str | None = None
    metric: str | None = None
    start: str | None = Field(None, alias="from")
    end: str | None = Field(None, alias="to")
    granularity: Granularity = "raw"
    limit: (
        Annotated[int, Field(ge=1, le=10_000), BeforeValidator(coerce_numeric_query)]
        | None
    ) = None

    @field_validator("start", "end")
    @classmethod
    def validate_bounds(cls, value: str | None) -> str | None:
        return _validated_timestamp(value) if value else None

    @field_validator("granularity", mode="before")
    @classmethod
    def validate_granularity(cls, value: object) -> object:
        if value not in GRANULARITIES:
            raise PydanticCustomError(
                "invalid_value",
                'Invalid option: expected one of "raw"|"5min"|"hour"|"day"',
            )
        return value


_validate_reading = validate_body(ReadingInput)
_validate_bulk_readings = validate_body(BulkReadingInput)
_validate_reading_query = validate_query(ReadingQuery)


def _owner(value: str) -> str:
    identifier = resource_id(value)
    if identifier is None:
        raise ApiError(
            400, "readings.error.invalidOwner", "Readings require a valid account ID"
        )
    return identifier


def _reading(row: Row) -> ReadingRow:
    metadata = row.get("metadata")
    if isinstance(metadata, str):
        try:
            metadata = json.loads(metadata)
        except (ValueError, RecursionError):
            metadata = None
    return {
        "id": row["id"],
        "owner_id": row["owner_id"],
        "sensor_id": row["sensor_id"],
        "metric": row["metric"],
        "value": _number(row["value"]),
        "unit": row["unit"],
        "recorded_at": _stamp(row["recorded_at"]),
        "metadata": metadata,
    }


class Readings:
    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _value(self, owner: str, entry: ReadingInput) -> Row:
        return {
            "owner_id": owner,
            **entry.model_dump(),
            "recorded_at": _stamp(entry.recorded_at)
            if entry.recorded_at is not None
            else datetime.now(UTC),
        }

    async def ingest_reading(self, owner_id: str, entry: ReadingInput) -> ReadingRow:
        return _reading(
            await self.store.create(_TABLE, self._value(_owner(owner_id), entry))
        )

    async def ingest_bulk(self, owner_id: str, entries: list[ReadingInput]) -> int:
        owner = _owner(owner_id)
        width = len(_FIELDS)
        async with self.store.transaction():
            for group in batched(entries, 100):
                rows = [self._value(owner, entry) for entry in group]
                values = [row[field] for row in rows for field in _FIELDS]
                placeholders = [
                    "("
                    + ", ".join(
                        f"${index}" for index in range(start + 1, start + width + 1)
                    )
                    + ")"
                    for start in range(0, len(values), width)
                ]
                await self.store.database.query(
                    f"INSERT INTO readings ({', '.join(_FIELDS)}) VALUES {', '.join(placeholders)}",
                    values,
                )
        return len(entries)

    def _where(self, owner_id: str, query: ReadingQuery) -> tuple[str, list[object]]:
        values: list[object] = [_owner(owner_id)]
        terms = ["owner_id = $1"]
        for name, value in (("sensor_id", query.sensor_id), ("metric", query.metric)):
            if value:
                values.append(value)
                terms.append(f"{name} = ${len(values)}")
        for operator, stamp in ((">=", query.start), ("<=", query.end)):
            if stamp:
                values.append(_stamp(stamp))
                bound = f"${len(values)}"
                if self._sqlite:
                    terms.append(
                        f"julianday(recorded_at) {operator} julianday({bound})"
                    )
                else:
                    terms.append(f"recorded_at {operator} {bound}")
        return " AND ".join(terms), values

    async def list_raw_readings(
        self, owner_id: str, query: ReadingQuery | None = None
    ) -> list[ReadingPoint]:
        options = query or ReadingQuery.model_validate({})
        where, values = self._where(owner_id, options)
        timestamp = "julianday(recorded_at)" if self._sqlite else "recorded_at"
        result = await self.store.database.query(
            f"SELECT recorded_at, value, metric, sensor_id, unit FROM readings WHERE {where} ORDER BY {timestamp}, id LIMIT ${len(values) + 1}",
            (*values, options.limit or 1000),
        )
        return [
            {
                "recorded_at": _wire_timestamp(row["recorded_at"]),
                "value": _number(row["value"]),
                "metric": row["metric"],
                "sensor_id": row["sensor_id"],
                "unit": row["unit"],
            }
            for row in result.rows
        ]

    def _bucket(self, size: BucketSize) -> str:
        if not self._sqlite:
            return _PG_BUCKETS[size]
        seconds = _SECONDS[size]
        epoch = "CAST(strftime('%s', recorded_at) AS INTEGER)"
        return f"strftime('%Y-%m-%dT%H:%M:00.000Z', {epoch} - (({epoch} % {seconds} + {seconds}) % {seconds}), 'unixepoch')"

    async def list_aggregated_readings(
        self, owner_id: str, query: ReadingQuery
    ) -> list[AggregatedPoint]:
        if query.granularity == "raw":
            raise ValueError("An aggregate requires a bucket size")
        where, values = self._where(owner_id, query)
        amount = "value" if self._sqlite else "CAST(value AS NUMERIC)"
        result = await self.store.database.query(
            f"SELECT {self._bucket(query.granularity)} AS bucket_at, metric, sensor_id, "
            f"MIN(value) AS min, MAX(value) AS max, AVG({amount}) AS avg, SUM({amount}) AS sum, COUNT(*) AS count "
            f"FROM readings WHERE {where} GROUP BY bucket_at, metric, sensor_id ORDER BY bucket_at, metric, sensor_id LIMIT ${len(values) + 1}",
            (*values, query.limit or 5000),
        )
        return [
            {
                "bucket_at": _wire_timestamp(row["bucket_at"]),
                "metric": row["metric"],
                "sensor_id": row["sensor_id"],
                "min": _number(row["min"]),
                "max": _number(row["max"]),
                "avg": _number(row["avg"]),
                "sum": _number(row["sum"]),
                "count": int(row["count"]),
            }
            for row in result.rows
        ]

    async def count_readings(self, owner_id: str) -> int:
        return await self.store.count(_TABLE, owner_id=_owner(owner_id))


class ReadingRoutes:
    def __init__(self, readings: Readings, sessions: Sessions) -> None:
        self.readings, self.sessions = readings, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/readings")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/bulk", self.bulk, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        return router

    async def create(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = cast(ReadingInput, (await _validate_reading(request)).body)
        return json_response(await self.readings.ingest_reading(user, body), 201)

    async def bulk(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = cast(BulkReadingInput, (await _validate_bulk_readings(request)).body)
        return json_response(
            {"inserted": await self.readings.ingest_bulk(user, body.readings)}, 201
        )

    async def list(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        query = cast(ReadingQuery, (await _validate_reading_query(request)).query)
        rows = await (
            self.readings.list_raw_readings(user, query)
            if query.granularity == "raw"
            else self.readings.list_aggregated_readings(user, query)
        )
        return json_response(rows)
