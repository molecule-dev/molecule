"""Private medication schedules and dose logs."""

import json
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.i18n import I18nProvider
from molecule_api.session import Sessions, resource_id

_MEDICATIONS = "medications"
_LOGS = "medication_logs"
type MedicationFrequency = Literal[
    "once",
    "daily",
    "twice_daily",
    "three_times_daily",
    "four_times_daily",
    "as_needed",
    "weekly",
    "custom",
]
type LogStatus = Literal["taken", "skipped", "late", "missed"]
RequiredName = Annotated[str, StringConstraints(min_length=1, max_length=255)]
Dose = Annotated[str, StringConstraints(min_length=1, max_length=80)]
Notes = Annotated[str, StringConstraints(max_length=2000)]
DayTime = Annotated[str, StringConstraints(pattern=r"^[0-9]{2}:[0-9]{2}$")]


def _timestamp(value: str | datetime) -> datetime:
    try:
        stamp = datetime.fromisoformat(value) if isinstance(value, str) else value
        return stamp.replace(tzinfo=stamp.tzinfo or UTC).astimezone(UTC)
    except (OverflowError, ValueError):
        raise ApiError(
            400, "medication.invalidDate", "Medication log time is invalid"
        ) from None


class MedicationFields(BaseModel):
    name: RequiredName | None = None
    generic_name: Annotated[str, StringConstraints(max_length=255)] | None = None
    dosage: Dose | None = None
    unit: Annotated[str, StringConstraints(max_length=40)] | None = None
    frequency: MedicationFrequency | None = None
    times_of_day: list[DayTime] | None = None
    start_date: date | None = None
    end_date: date | None = None
    notes: Notes | None = None

    @field_validator("name", "dosage", "frequency", "times_of_day", mode="before")
    @classmethod
    def non_nullable(cls, value: object) -> object:
        if value is None:
            raise ValueError("This medication field requires a value")
        return value

    @field_validator("start_date", "end_date", mode="before")
    @classmethod
    def dates(cls, value: object) -> date | None:
        if value is None or isinstance(value, date):
            return value
        if not isinstance(value, str):
            raise ValueError("Expected a calendar date")  # noqa: TRY004 - Pydantic reports ValueError as input validation
        return date.fromisoformat(value)


class MedicationInput(MedicationFields):
    name: RequiredName
    dosage: Dose


class MedicationPatch(MedicationFields):
    is_active: Annotated[bool, Field(strict=True)] | None = None

    @field_validator("is_active", mode="before")
    @classmethod
    def active_requires_value(cls, value: object) -> object:
        if value is None:
            raise ValueError("is_active requires a value")
        return value


class DoseInput(BaseModel):
    taken_at: str | None = None
    status: LogStatus = "taken"
    notes: Notes | None = None

    @field_validator("taken_at", mode="before")
    @classmethod
    def supplied_log_time_requires_value(cls, value: object) -> object:
        if value is None:
            raise ValueError("taken_at requires a value")
        return value


def _medication(row: Row) -> Row:
    times = row["times_of_day"]
    if isinstance(times, str):
        try:
            times = json.loads(times)
        except ValueError:
            times = []
    return {
        **row,
        "times_of_day": times if isinstance(times, list) else [],
        "is_active": bool(row["is_active"]),
    }


class Medications:
    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _fields(self, body: MedicationFields) -> Row:
        fields = body.model_dump(exclude_unset=True)
        if self._sqlite:
            for key in ("start_date", "end_date"):
                if isinstance(value := fields.get(key), date):
                    fields[key] = value.isoformat()
        return fields

    async def list_for_owner(
        self, owner_id: str, *, include_inactive: bool = False
    ) -> list[Row]:
        filters: Row = {"owner_id": resource_id(owner_id)}
        if not include_inactive:
            filters["is_active"] = True
        rows = await self.store.find_many(
            _MEDICATIONS, limit=None, order_by=("name", "id"), **filters
        )
        return [_medication(row) for row in rows]

    async def get_for_owner(self, medication_id: str, owner_id: str) -> Row | None:
        row = await self.store.find_one(
            _MEDICATIONS, id=resource_id(medication_id), owner_id=resource_id(owner_id)
        )
        return _medication(row) if row is not None else None

    async def create_for_owner(self, owner_id: str, body: MedicationInput) -> Row:
        owner = resource_id(owner_id)
        if owner is None:
            raise ApiError(
                400,
                "medication.invalidOwner",
                "Medication records require a valid account ID",
            )
        return _medication(
            await self.store.create(
                _MEDICATIONS, {"owner_id": owner, **self._fields(body)}
            )
        )

    async def update_for_owner(
        self, medication_id: str, owner_id: str, body: MedicationPatch
    ) -> Row | None:
        updated = await self.store.update(
            _MEDICATIONS,
            {**self._fields(body), "updated_at": datetime.now(UTC)},
            id=resource_id(medication_id),
            owner_id=resource_id(owner_id),
        )
        return _medication(updated) if updated is not None else None

    async def delete_for_owner(self, medication_id: str, owner_id: str) -> bool:
        return bool(
            await self.store.delete(
                _MEDICATIONS,
                id=resource_id(medication_id),
                owner_id=resource_id(owner_id),
            )
        )

    async def log_dose(
        self, medication_id: str, owner_id: str, body: DoseInput
    ) -> Row | None:
        identifier, owner = resource_id(medication_id), resource_id(owner_id)
        async with self.store.transaction():
            parent = await self.store.find_one_for_update(
                _MEDICATIONS, id=identifier, owner_id=owner
            )
            if parent is None:
                return None
            return await self.store.create(
                _LOGS,
                {
                    "medication_id": identifier,
                    "owner_id": owner,
                    "notes": body.notes,
                    "status": body.status,
                    "taken_at": _timestamp(body.taken_at)
                    if body.taken_at is not None
                    else datetime.now(UTC),
                },
            )

    def _window(
        self,
        start: str | datetime | None,
        end: str | datetime | None,
        values: list[object],
    ) -> str:
        conditions = []
        for operator, value in ((">=", start), ("<=", end)):
            if value is not None:
                values.append(_timestamp(value))
                column = "julianday(taken_at)" if self._sqlite else "taken_at"
                placeholder = f"${len(values)}"
                if self._sqlite:
                    placeholder = f"julianday({placeholder})"
                conditions.append(f" AND {column} {operator} {placeholder}")
        return "".join(conditions)

    async def list_logs(
        self,
        medication_id: str,
        owner_id: str,
        *,
        start: str | None = None,
        end: str | None = None,
        limit: int = 200,
    ) -> list[Row] | None:
        med = await self.get_for_owner(medication_id, owner_id)
        if med is None:
            return None
        values: list[object] = [med["id"], med["owner_id"]]
        window = self._window(start, end, values)
        stamp = "julianday(taken_at)" if self._sqlite else "taken_at"
        result = await self.store.database.query(
            f"SELECT * FROM medication_logs WHERE medication_id = $1 AND owner_id = $2{window} ORDER BY {stamp} DESC, id LIMIT ${len(values) + 1}",
            (*values, limit),
        )
        return [{**row, "taken_at": _timestamp(row["taken_at"])} for row in result.rows]

    async def adherence_rate(
        self, owner_id: str, start: str | datetime, end: str | datetime
    ) -> Row:
        values: list[object] = [resource_id(owner_id)]
        window = self._window(start, end, values)
        result = await self.store.database.query(
            f"SELECT COUNT(*) AS total, COUNT(CASE WHEN status = 'taken' THEN 1 END) AS taken FROM medication_logs WHERE owner_id = $1{window}",
            values,
        )
        counts = result.rows[0]
        return {
            **counts,
            "rate": counts["taken"] / counts["total"] if counts["total"] else 0,
        }


class MedicationRoutes:
    def __init__(
        self,
        medications: Medications,
        sessions: Sessions,
        i18n: I18nProvider | None = None,
    ) -> None:
        self.medications, self.sessions = medications, sessions
        self.i18n = i18n

    def _not_found(self) -> Response:
        message = "Medication not found"
        if self.i18n is not None:
            message = self.i18n.translate("medication.notFound", default=message)
        return json_response({"error": message}, 404)

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/medications")
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/adherence", self.adherence, methods=["GET"])
        router.add_api_route("/{id}", self.get, methods=["GET"])
        router.add_api_route("/{id}", self.update, methods=["PUT"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"], status_code=204)
        router.add_api_route("/{id}/logs", self.logs, methods=["GET"])
        router.add_api_route("/{id}/logs", self.log, methods=["POST"], status_code=201)
        return router

    async def list(self, request: Request) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        return json_response(
            await self.medications.list_for_owner(owner, include_inactive=True)
        )

    async def create(self, request: Request) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            MedicationInput,
            validation_key="validation.error.invalidInput",
            message="Invalid medication",
        )
        return json_response(await self.medications.create_for_owner(owner, body), 201)

    async def get(self, request: Request, id: str) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        medication = await self.medications.get_for_owner(id, owner)
        return (
            json_response(medication) if medication is not None else self._not_found()
        )

    async def update(self, request: Request, id: str) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            MedicationPatch,
            validation_key="validation.error.invalidInput",
            message="Invalid medication update",
        )
        medication = await self.medications.update_for_owner(id, owner, body)
        return (
            json_response(medication) if medication is not None else self._not_found()
        )

    async def delete(self, request: Request, id: str) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        removed = await self.medications.delete_for_owner(id, owner)
        return Response(status_code=204) if removed else self._not_found()

    async def logs(self, request: Request, id: str) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        logs = await self.medications.list_logs(
            id,
            owner,
            start=request.query_params.get("from"),
            end=request.query_params.get("to"),
        )
        return json_response(logs) if logs is not None else self._not_found()

    async def log(self, request: Request, id: str) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            DoseInput,
            validation_key="validation.error.invalidInput",
            message="Invalid dose log",
        )
        log = await self.medications.log_dose(id, owner, body)
        return json_response(log, 201) if log is not None else self._not_found()

    async def adherence(self, request: Request) -> Response:
        owner = (await self.sessions.authenticate(request)).user_id
        now = datetime.now(UTC)
        return json_response(
            await self.medications.adherence_rate(
                owner,
                request.query_params.get("from") or now - timedelta(days=30),
                request.query_params.get("to") or now,
            )
        )
