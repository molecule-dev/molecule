"""Owner-scoped tasks, due dates, completion timestamps, and bulk ordering."""

import re
from datetime import UTC, date, datetime
from decimal import Decimal
from functools import cache, partial
from typing import Annotated, Literal, cast

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    Field,
    FiniteFloat,
    StringConstraints,
    ValidationInfo,
    field_validator,
)
from pydantic_core import PydanticCustomError

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.i18n import I18nProvider
from molecule_api.request_validation import (
    UuidString,
    coerce_numeric_query,
    validate_body,
    validate_query,
)
from molecule_api.session import Sessions
from molecule_api.validation import validate_utf16_limit

_TABLE = "tasks"
_INTERVAL = re.compile(
    r"every\s+[0-9]+\s+(day|week|month|year)s?", re.IGNORECASE | re.ASCII
)
_RECURRING = {"day": "daily", "week": "weekly", "month": "monthly", "year": "yearly"}
_NULLABLE = {"parent_id", "due_date", "due_time", "recurrence_rule"}
Title = Annotated[
    str,
    StringConstraints(min_length=1, max_length=1000),
    AfterValidator(partial(validate_utf16_limit, maximum=1000)),
]
Description = Annotated[
    str,
    StringConstraints(max_length=10_000),
    AfterValidator(partial(validate_utf16_limit, maximum=10_000)),
]


def _json_number(value: object) -> object:
    if type(value) not in (int, float):
        raise PydanticCustomError("invalid_type", "A JSON number is required")
    return value


Position = Annotated[FiniteFloat, BeforeValidator(_json_number)]
Priority = Annotated[int, Field(ge=1, le=4), BeforeValidator(_json_number)]


class TaskPatch(BaseModel):
    title: Title | None = None
    description: Description | None = None
    parent_id: UuidString | None = None
    priority: Priority | None = None
    due_date: str | None = None
    due_time: str | None = None
    recurrence_rule: str | None = None
    position: Position | None = None

    @field_validator("*", mode="before")
    @classmethod
    def reject_nulls(cls, value: object, info: ValidationInfo) -> object:
        if value is None and info.field_name not in _NULLABLE:
            raise PydanticCustomError(
                "invalid_type", "An explicitly supplied field must contain a value"
            )
        return value


class TaskCreate(TaskPatch):
    title: Title


class TaskUpdate(TaskPatch):
    is_completed: Annotated[bool, Field(strict=True)] | None = None


class TaskPosition(BaseModel):
    id: UuidString
    position: Position


class TaskReorder(BaseModel):
    tasks: Annotated[list[TaskPosition], Field(min_length=1)]


class TaskList(BaseModel):
    parent_id: UuidString | None = None
    completed: Annotated[bool, BeforeValidator(bool)] | None = None
    due_date: str | None = None
    filter: Literal["today", "upcoming"] | None = None
    limit: (
        Annotated[int, Field(ge=1, le=500), BeforeValidator(coerce_numeric_query)]
        | None
    ) = None
    offset: Annotated[
        int, Field(ge=0, le=2**53 - 1), BeforeValidator(coerce_numeric_query)
    ] = 0


_validate_list = validate_query(TaskList)
_validate_body = cache(validate_body)


def _wire(row: Row) -> Row:
    recurrence_rule = row["recurrence_rule"]
    match = _INTERVAL.fullmatch(recurrence_rule) if recurrence_rule else None
    due = row["due_date"]
    priority = row["priority"]
    return {
        "id": row["id"],
        "title": row["title"],
        "description": row["description"],
        "priority": priority if priority in (1, 2, 3, 4) else 4,
        "due_date": str(due)[:10] if due is not None else None,
        "due_time": row["due_time"],
        "parent_id": row["parent_id"],
        "recurrence_rule": recurrence_rule,
        "recurring": _RECURRING[match[1].lower()] if match else None,
        "completed": bool(row["is_completed"]),
        "completed_at": row["completed_at"],
        "position": float(row["position"]),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


class Tasks:
    """Apply owner filters in SQL and keep completion and bulk writes atomic."""

    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._postgresql = getattr(store.database, "provider", None) == "postgresql"

    def _date(self, raw: str | None) -> str | date | None:
        if raw is None:
            return None
        try:
            normalized = date.fromisoformat(raw[:10])
        except ValueError:
            raise ApiError(
                400, "validation.error.invalidInput", "Invalid due date."
            ) from None
        return normalized if self._postgresql else normalized.isoformat()

    def _fields(self, body: TaskPatch) -> Row:
        fields = body.model_dump(mode="json", exclude_unset=True)
        if "due_date" in fields:
            fields["due_date"] = self._date(fields["due_date"])
        if "position" in fields and self._postgresql:
            fields["position"] = Decimal(str(fields["position"]))
        return fields

    async def list_tasks(self, owner_id: str, query: TaskList) -> list[Row]:
        filters: Row = {"owner_id": owner_id}
        if "parent_id" in query.model_fields_set:
            filters["parent_id"] = (
                str(query.parent_id) if query.parent_id is not None else None
            )
        if query.completed is not None:
            filters["is_completed"] = query.completed
        if query.due_date:
            filters["due_date"] = self._date(query.due_date)
        if query.filter == "today":
            today = self._date(datetime.now(UTC).date().isoformat())
            if "due_date" in filters and filters["due_date"] != today:
                return []
            filters["due_date"] = today
        if query.filter is not None:
            if query.completed:
                return []
            filters["is_completed"] = False
        limit = (
            query.limit
            if query.limit is not None
            else (2**31 - 1 if query.offset else None)
        )
        rows = await self.store.find_many(
            _TABLE,
            order_by=(("priority", True), ("position", False)),
            limit=limit,
            offset=query.offset,
            present=("due_date",) if query.filter == "upcoming" else (),
            **filters,
        )
        return [_wire(row) for row in rows]

    async def get(self, owner_id: str, task_id: str) -> Row | None:
        row = await self.store.find_one(_TABLE, id=task_id, owner_id=owner_id)
        return _wire(row) if row is not None else None

    async def create(self, owner_id: str, body: TaskCreate) -> Row:
        return _wire(
            await self.store.create(
                _TABLE, {"owner_id": owner_id, **self._fields(body)}
            )
        )

    async def update(self, owner_id: str, task_id: str, body: TaskUpdate) -> Row | None:
        async with self.store.transaction():
            row = await self.store.find_one_for_update(
                _TABLE, id=task_id, owner_id=owner_id
            )
            if row is None:
                return None
            fields = self._fields(body)
            if fields:
                now = datetime.now(UTC)
                fields["updated_at"] = now
                if (
                    body.is_completed is not None
                    and bool(row["is_completed"]) != body.is_completed
                ):
                    fields["completed_at"] = now if body.is_completed else None
                row = await self.store.update(
                    _TABLE, fields, id=task_id, owner_id=owner_id
                )
            return _wire(row) if row is not None else None

    async def delete(self, owner_id: str, task_id: str) -> bool:
        return bool(await self.store.delete(_TABLE, id=task_id, owner_id=owner_id))

    async def reorder(self, owner_id: str, items: list[TaskPosition]) -> int:
        updated = 0
        now = datetime.now(UTC)
        async with self.store.transaction():
            for item in sorted(items, key=lambda entry: entry.id):
                position = (
                    Decimal(str(item.position)) if self._postgresql else item.position
                )
                row = await self.store.update(
                    _TABLE,
                    {"position": position, "updated_at": now},
                    id=str(item.id),
                    owner_id=owner_id,
                )
                updated += row is not None
        return updated


def _not_found(request: Request) -> Response:
    translator = request.app.state.bonds.get("i18n")
    message = (
        translator.translate("task.notFound", default="Task not found")
        if isinstance(translator, I18nProvider)
        else "Task not found"
    )
    return json_response({"error": message}, 404)


class TaskRoutes:
    """Mount task endpoints under the standard API prefix."""

    def __init__(self, tasks: Tasks, sessions: Sessions) -> None:
        self.tasks = tasks
        self.sessions = sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/tasks")
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/reorder", self.reorder, methods=["POST"])
        router.add_api_route("/{task_id}", self.read, methods=["GET"])
        router.add_api_route("/{task_id}", self.update, methods=["PUT"])
        router.add_api_route(
            "/{task_id}", self.delete, methods=["DELETE"], status_code=204
        )
        return router

    async def _owner(self, request: Request) -> str:
        return (await self.sessions.authenticate(request)).user_id

    @staticmethod
    async def _parse[Input: BaseModel](request: Request, model: type[Input]) -> Input:
        return cast(Input, (await _validate_body(model)(request)).body)

    async def list(self, request: Request) -> Response:
        owner = await self._owner(request)
        query = cast(TaskList, (await _validate_list(request)).query)
        return json_response(await self.tasks.list_tasks(owner, query))

    async def create(self, request: Request) -> Response:
        owner = await self._owner(request)
        body = await self._parse(request, TaskCreate)
        return json_response(await self.tasks.create(owner, body), 201)

    async def read(self, request: Request, task_id: str) -> Response:
        task = await self.tasks.get(await self._owner(request), task_id)
        return json_response(task) if task is not None else _not_found(request)

    async def update(self, request: Request, task_id: str) -> Response:
        owner = await self._owner(request)
        body = await self._parse(request, TaskUpdate)
        changed = await self.tasks.update(owner, task_id, body)
        return json_response(changed) if changed is not None else _not_found(request)

    async def reorder(self, request: Request) -> Response:
        owner = await self._owner(request)
        body = await self._parse(request, TaskReorder)
        return json_response({"updated": await self.tasks.reorder(owner, body.tasks)})

    async def delete(self, request: Request, task_id: str) -> Response:
        return (
            Response(status_code=204)
            if await self.tasks.delete(await self._owner(request), task_id)
            else _not_found(request)
        )
