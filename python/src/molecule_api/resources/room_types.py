"""Public room-type listings with administrator-controlled inventory and pricing."""

import re
from datetime import UTC, datetime
from typing import Annotated, NotRequired, TypedDict

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
)

from molecule_api.config import parse_config_json
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, resource_operation
from molecule_api.js_values import JS_SPACE_CLASS
from molecule_api.permissions import Permissions
from molecule_api.resources.access import can_manage
from molecule_api.session import Sessions, resource_id

_TABLE = "room_types"
_PERMISSION_RESOURCE = "roomType"
_MAX_INTEGER = 2**31 - 1
_DECIMAL_PREFIX = re.compile(rf"^[{JS_SPACE_CLASS}]*([+-]?[0-9]+)")
_VALIDATION = {
    "capacity": ("invalidCapacity", "capacity must be a positive number"),
    "baseRateCents": ("invalidRate", "baseRateCents must be a non-negative number"),
    "totalUnits": ("invalidTotalUnits", "totalUnits must be a non-negative number"),
}


def _int_number(value: object) -> object:
    return int(value) if isinstance(value, float) and value.is_integer() else value


Name = Annotated[str, StringConstraints(min_length=1)]
Capacity = Annotated[
    int, Field(strict=True, ge=1, le=_MAX_INTEGER), BeforeValidator(_int_number)
]
Count = Annotated[
    int, Field(strict=True, ge=0, le=_MAX_INTEGER), BeforeValidator(_int_number)
]
StrictBool = Annotated[bool, Field(strict=True)]


class RoomType(TypedDict):
    id: str
    propertyId: str
    name: str
    capacity: int
    baseRateCents: int
    currency: str
    amenities: list[str]
    photos: list[str]
    totalUnits: int
    active: bool
    createdAt: str | datetime
    updatedAt: str | datetime
    description: NotRequired[str]
    metadata: NotRequired[dict[str, object]]


class PaginatedRoomTypes(TypedDict):
    data: list[RoomType]
    total: int
    page: int
    limit: int


class RoomTypePatch(BaseModel):
    name: Name | None = None
    capacity: Capacity | None = None
    baseRateCents: Count | None = None
    totalUnits: Count | None = None
    currency: Name | None = None
    description: str | None = None
    amenities: list[str] | None = None
    photos: list[str] | None = None
    active: StrictBool | None = None
    metadata: dict[str, object] | None = None

    @field_validator(
        "name",
        "capacity",
        "baseRateCents",
        "totalUnits",
        "currency",
        "active",
        mode="before",
    )
    @classmethod
    def non_nullable(cls, value: object) -> object:
        if value is None:
            raise ValueError("This room-type field requires a value")
        return value


class RoomTypeInput(RoomTypePatch):
    propertyId: Name
    name: Name
    capacity: Capacity
    baseRateCents: Count
    totalUnits: Count
    currency: Name


def _decode(value: object) -> object:
    if isinstance(value, str):
        try:
            return parse_config_json(value)
        except (ValueError, RecursionError):
            return None
    return value


def _strings(value: object) -> list[str]:
    items = _decode(value)
    return (
        [item for item in items if isinstance(item, str)]
        if isinstance(items, list)
        else []
    )


def _room_type(row: Row) -> RoomType:
    result: RoomType = {
        "id": row["id"],
        "propertyId": row["propertyId"],
        "name": row["name"],
        "capacity": row["capacity"],
        "baseRateCents": row["baseRateCents"],
        "currency": row["currency"],
        "amenities": _strings(row["amenities"]),
        "photos": _strings(row["photos"]),
        "totalUnits": row["totalUnits"],
        "active": bool(row["active"]),
        "createdAt": row["createdAt"],
        "updatedAt": row["updatedAt"],
    }
    if row.get("description"):
        result["description"] = row["description"]
    metadata = _decode(row.get("metadata"))
    if isinstance(metadata, dict):
        result["metadata"] = metadata
    return result


def _not_found() -> ApiError:
    return ApiError(404, "roomType.error.notFound", "Room type not found")


def _integer(raw: str) -> int | None:
    digits = _DECIMAL_PREFIX.match(raw)
    return int(digits[1][:300]) if digits else None


async def _parse[T: RoomTypePatch](request: Request, model: type[T]) -> T:
    try:
        return model.model_validate_json(await request.body())
    except ValidationError as error:
        fields = {
            item["loc"][0] for item in error.errors(include_input=False) if item["loc"]
        }
        key, message = "fieldsRequired", "Invalid room-type payload"
        if not fields.intersection({"propertyId", "name", "currency"}):
            key, description = next(
                (details for field, details in _VALIDATION.items() if field in fields),
                (key, message),
            )
            if model is RoomTypePatch:
                message = description
        raise ApiError(400, f"roomType.error.{key}", message) from None


class RoomTypes:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def list_room_types(
        self,
        *,
        property_id: str | None,
        active_only: bool,
        min_capacity: int | None,
        page: int,
        limit: int,
    ) -> PaginatedRoomTypes:
        filters = []
        values: list[object] = []
        if property_id:
            values.append(property_id)
            filters.append(f'"propertyId" = ${len(values)}')
        if active_only:
            filters.append('"active" = TRUE')
        if min_capacity is not None:
            values.append(min(_MAX_INTEGER + 1, max(-_MAX_INTEGER - 1, min_capacity)))
            filters.append(f'CAST("capacity" AS BIGINT) >= ${len(values)}')
        where = " WHERE " + " AND ".join(filters) if filters else ""
        count = await self.store.database.query(
            f'SELECT COUNT(*) AS total FROM "room_types"{where}', values
        )
        rows = await self.store.database.query(
            f'SELECT * FROM "room_types"{where} ORDER BY "capacity" DESC, "id" '
            f"LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}",
            (*values, limit, min(2**63 - 1, (page - 1) * limit)),
        )
        return {
            "data": [_room_type(row) for row in rows.rows],
            "total": int(count.rows[0]["total"]),
            "page": page,
            "limit": limit,
        }

    async def read(self, room_id: str) -> RoomType:
        identifier = resource_id(room_id)
        row = await self.store.find_one(_TABLE, id=identifier) if identifier else None
        if row is None:
            raise _not_found()
        return _room_type(row)

    async def create(self, body: RoomTypeInput) -> RoomType:
        values = {
            **body.model_dump(),
            "amenities": body.amenities or [],
            "photos": body.photos or [],
            "active": body.active if body.active is not None else True,
        }
        return _room_type(await self.store.create(_TABLE, values))

    async def update(self, room_id: str, body: RoomTypePatch) -> RoomType:
        identifier = resource_id(room_id)
        if identifier is None:
            raise _not_found()
        values = body.model_dump(exclude_unset=True)
        if not values:
            return await self.read(room_id)
        row = await self.store.update(
            _TABLE, {**values, "updatedAt": datetime.now(UTC)}, id=identifier
        )
        if row is None:
            raise _not_found()
        return _room_type(row)

    async def delete(self, room_id: str) -> None:
        identifier = resource_id(room_id)
        if not identifier or not await self.store.delete(_TABLE, id=identifier):
            raise _not_found()


class RoomTypeRoutes:
    def __init__(
        self, room_types: RoomTypes, sessions: Sessions, permissions: Permissions
    ) -> None:
        self.room_types, self.sessions, self.permissions = (
            room_types,
            sessions,
            permissions,
        )

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/room-types")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{id}", self.read, methods=["GET"])
        router.add_api_route("/{id}", self.update, methods=["PATCH"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"], status_code=204)
        return router

    async def _admin(self, request: Request) -> None:
        try:
            session = await self.sessions.authenticate(request)
        except ApiError as error:
            if error.status != 401:
                raise
            raise ApiError(
                401,
                "roomType.error.unauthorized",
                "Unauthorized",
                headers=error.headers,
            ) from None
        if not await can_manage(session, self.permissions, _PERMISSION_RESOURCE):
            raise ApiError(
                403,
                "roomType.error.forbidden",
                "Admin access required to manage room types",
            )

    async def list(self, request: Request) -> Response:
        query = request.query_params
        property_ids, active = query.getlist("propertyId"), query.getlist("activeOnly")
        with resource_operation(
            "roomType.error.listFailed", "Failed to list room types"
        ):
            page = await self.room_types.list_room_types(
                property_id=property_ids[0] if len(property_ids) == 1 else None,
                active_only=len(active) == 1 and active[0] != "false",
                min_capacity=_integer(",".join(query.getlist("minCapacity"))),
                page=max(1, _integer(",".join(query.getlist("page"))) or 1),
                limit=min(
                    100, max(1, _integer(",".join(query.getlist("limit"))) or 20)
                ),
            )
        return json_response(page)

    async def read(self, id: str) -> Response:
        with resource_operation(
            "roomType.error.readFailed", "Failed to read room type"
        ):
            room = await self.room_types.read(id)
        return json_response(room)

    async def create(self, request: Request) -> Response:
        await self._admin(request)
        values = await _parse(request, RoomTypeInput)
        with resource_operation(
            "roomType.error.createFailed", "Failed to create room type"
        ):
            room = await self.room_types.create(values)
        return json_response(room, 201)

    async def update(self, request: Request, id: str) -> Response:
        await self._admin(request)
        values = await _parse(request, RoomTypePatch)
        with resource_operation(
            "roomType.error.updateFailed", "Failed to update room type"
        ):
            room = await self.room_types.update(id, values)
        return json_response(room)

    async def delete(self, request: Request, id: str) -> Response:
        await self._admin(request)
        with resource_operation(
            "roomType.error.deleteFailed", "Failed to delete room type"
        ):
            await self.room_types.delete(id)
        return Response(status_code=204)
