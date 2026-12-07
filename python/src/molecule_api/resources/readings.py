"""Account-owned time series, atomic ingestion, and UTC aggregation."""

import json
from datetime import UTC, datetime
from itertools import batched
from math import isfinite
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.session import Sessions, resource_id

type BucketSize = Literal["5min", "hour", "day"]
type Granularity = Literal["raw", "5min", "hour", "day"]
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


def _stamp(value: str | datetime) -> datetime:
    timestamp = datetime.fromisoformat(value) if isinstance(value, str) else value
    timestamp = timestamp.replace(tzinfo=timestamp.tzinfo or UTC).astimezone(UTC)
    return timestamp.replace(microsecond=timestamp.microsecond // 1000 * 1000)


def _validated_timestamp(value: str | None) -> str | None:
    if value is not None:
        try:
            _stamp(value)
        except (OverflowError, ValueError):
            raise ValueError("Expected an ISO timestamp") from None
    return value


class ReadingInput(BaseModel):
    sensor_id: Annotated[str, StringConstraints(min_length=1, max_length=120)]
    metric: Annotated[str, StringConstraints(min_length=1, max_length=80)]
    value: Annotated[float, Field(strict=True, allow_inf_nan=False)]
    unit: Annotated[str, StringConstraints(max_length=40)] | None = None
    recorded_at: str | None = None
    metadata: dict[str, object] | None = None

    _valid_date = field_validator("recorded_at")(_validated_timestamp)


class BulkReadingInput(BaseModel):
    readings: Annotated[list[ReadingInput], Field(min_length=1, max_length=10_000)]


class ReadingQuery(BaseModel):
    sensor_id: str | None = None
    metric: str | None = None
    start: str | None = Field(None, alias="from")
    end: str | None = Field(None, alias="to")
    granularity: Granularity = "raw"
    limit: Annotated[int, Field(ge=1, le=10_000)] | None = None

    _valid_dates = field_validator("start", "end")(_validated_timestamp)


def _owner(value: str) -> str:
    identifier = resource_id(value)
    if identifier is None:
        raise ApiError(
            400, "readings.error.invalidOwner", "Readings require a valid account ID"
        )
    return identifier


def _reading(row: Row) -> Row:
    result = {**row, "recorded_at": _stamp(row["recorded_at"])}
    metadata = row.get("metadata")
    if isinstance(metadata, str):
        try:
            result["metadata"] = json.loads(metadata)
        except ValueError:
            result["metadata"] = None
    return result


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

    async def ingest_reading(self, owner_id: str, entry: ReadingInput) -> Row:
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
    ) -> list[Row]:
        options = query or ReadingQuery.model_validate({})
        where, values = self._where(owner_id, options)
        timestamp = "julianday(recorded_at)" if self._sqlite else "recorded_at"
        result = await self.store.database.query(
            f"SELECT recorded_at, value, metric, sensor_id, unit FROM readings WHERE {where} ORDER BY {timestamp}, id LIMIT ${len(values) + 1}",
            (*values, options.limit or 1000),
        )
        return [_reading(row) for row in result.rows]

    def _bucket(self, size: BucketSize) -> str:
        if not self._sqlite:
            return _PG_BUCKETS[size]
        seconds = _SECONDS[size]
        epoch = "CAST(strftime('%s', recorded_at) AS INTEGER)"
        return f"strftime('%Y-%m-%dT%H:%M:00.000Z', {epoch} - (({epoch} % {seconds} + {seconds}) % {seconds}), 'unixepoch')"

    async def list_aggregated_readings(
        self, owner_id: str, query: ReadingQuery
    ) -> list[Row]:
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
        for row in result.rows:
            row["bucket_at"] = _stamp(row["bucket_at"])
            for field in ("min", "max", "avg", "sum"):
                value = float(row[field]) if row[field] is not None else float("nan")
                row[field] = value if isfinite(value) else None
        return result.rows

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
        body = await parse_resource_input(
            request,
            ReadingInput,
            validation_key="validation.error.invalidInput",
            message="Invalid reading",
        )
        return json_response(await self.readings.ingest_reading(user, body), 201)

    async def bulk(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            BulkReadingInput,
            validation_key="validation.error.invalidInput",
            message="Invalid bulk readings",
        )
        return json_response(
            {"inserted": await self.readings.ingest_bulk(user, body.readings)}, 201
        )

    async def list(self, request: Request) -> Response:
        user = (await self.sessions.authenticate(request)).user_id
        try:
            query = ReadingQuery.model_validate(dict(request.query_params))
        except ValidationError:
            raise ApiError(
                400, "validation.error.invalidInput", "Invalid reading filters"
            ) from None
        rows = await (
            self.readings.list_raw_readings(user, query)
            if query.granularity == "raw"
            else self.readings.list_aggregated_readings(user, query)
        )
        return json_response(rows)
