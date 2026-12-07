"""Public room-type listings with administrator-controlled inventory and pricing."""

import json
import re
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response
from molecule_api.permissions import Permissions
from molecule_api.resources.access import can_manage
from molecule_api.session import Sessions, resource_id

_TABLE = "room_types"
_PERMISSION_RESOURCE = "roomType"
_MAX_INTEGER = 2**31 - 1
Name = Annotated[str, StringConstraints(min_length=1)]
Capacity = Annotated[int, Field(strict=True, ge=1, le=_MAX_INTEGER)]
Count = Annotated[int, Field(strict=True, ge=0, le=_MAX_INTEGER)]
StrictBool = Annotated[bool, Field(strict=True)]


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
            return json.loads(value)
        except ValueError:
            return None
    return value


def _room_type(row: Row) -> Row:
    result = dict(row)
    if not result["description"]:
        del result["description"]
    for field in ("amenities", "photos"):
        items = _decode(result[field])
        result[field] = (
            [item for item in items if isinstance(item, str)]
            if isinstance(items, list)
            else []
        )
    metadata = _decode(result.pop("metadata"))
    if isinstance(metadata, dict):
        result["metadata"] = metadata
    result["active"] = bool(result["active"])
    return result


def _not_found() -> ApiError:
    return ApiError(404, "roomType.error.notFound", "Room type not found")


def _integer(raw: str | None) -> int | None:
    digits = re.match(r"[+-]?[0-9]+", (raw or "").lstrip())
    return int(digits[0][:22]) if digits else None


async def _parse[T: RoomTypePatch](request: Request, model: type[T]) -> T:
    try:
        return model.model_validate_json(await request.body())
    except ValidationError as error:
        fields = {
            item["loc"][0] for item in error.errors(include_input=False) if item["loc"]
        }
        keys = {
            "capacity": "invalidCapacity",
            "baseRateCents": "invalidRate",
            "totalUnits": "invalidTotalUnits",
        }
        key = "fieldsRequired"
        if not fields.intersection({"propertyId", "name", "currency"}):
            key = next((key for field, key in keys.items() if field in fields), key)
        raise ApiError(
            400, f"roomType.error.{key}", "Invalid room-type payload"
        ) from error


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
    ) -> Row:
        filters = []
        values: list[object] = []
        if property_id:
            values.append(property_id)
            filters.append(f'"propertyId" = ${len(values)}')
        if active_only:
            filters.append('"active" = TRUE')
        if min_capacity is not None:
            values.append(min(_MAX_INTEGER + 1, max(1, min_capacity)))
            filters.append(f'CAST("capacity" AS BIGINT) >= ${len(values)}')
        where = " WHERE " + " AND ".join(filters) if filters else ""
        count = await self.store.database.query(
            f'SELECT COUNT(*) AS total FROM "room_types"{where}', values
        )
        rows = await self.store.database.query(
            f'SELECT * FROM "room_types"{where} ORDER BY "capacity" DESC, "id" '
            f"LIMIT ${len(values) + 1} OFFSET ${len(values) + 2}",
            (*values, limit, (page - 1) * limit),
        )
        return {
            "data": [_room_type(row) for row in rows.rows],
            "total": count.rows[0]["total"],
            "page": page,
            "limit": limit,
        }

    async def read(self, room_id: str) -> Row:
        identifier = resource_id(room_id)
        row = await self.store.find_one(_TABLE, id=identifier) if identifier else None
        if row is None:
            raise _not_found()
        return _room_type(row)

    async def create(self, body: RoomTypeInput) -> Row:
        values = {
            **body.model_dump(),
            "amenities": body.amenities or [],
            "photos": body.photos or [],
            "active": body.active if body.active is not None else True,
        }
        return _room_type(await self.store.create(_TABLE, values))

    async def update(self, room_id: str, body: RoomTypePatch) -> Row:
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
        session = await self.sessions.authenticate(request)
        if not await can_manage(session, self.permissions, _PERMISSION_RESOURCE):
            raise ApiError(
                403,
                "roomType.error.forbidden",
                "Admin access required to manage room types",
            )

    async def list(self, request: Request) -> Response:
        query = request.query_params
        return json_response(
            await self.room_types.list_room_types(
                property_id=query.get("propertyId"),
                active_only=query.get("activeOnly") not in (None, "false"),
                min_capacity=_integer(query.get("minCapacity")),
                page=min(_MAX_INTEGER, max(1, _integer(query.get("page")) or 1)),
                limit=min(100, max(1, _integer(query.get("limit")) or 20)),
            )
        )

    async def read(self, id: str) -> Response:
        return json_response(await self.room_types.read(id))

    async def create(self, request: Request) -> Response:
        await self._admin(request)
        return json_response(
            await self.room_types.create(await _parse(request, RoomTypeInput)), 201
        )

    async def update(self, request: Request, id: str) -> Response:
        await self._admin(request)
        return json_response(
            await self.room_types.update(id, await _parse(request, RoomTypePatch))
        )

    async def delete(self, request: Request, id: str) -> Response:
        await self._admin(request)
        await self.room_types.delete(id)
        return Response(status_code=204)
