"""Property listings, owner-only drafts, and nested units, photos, and amenities."""

import re
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator

from molecule_api.database import DataStore, Ordering, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.session import Sessions, resource_id
from molecule_api.slug import slugify, unique_slug

_TABLE = "properties"
_MAX_SLUG = 255
_CHILD_ORDERS: dict[str, Ordering] = {
    "units": ("createdAt", "id"),
    "photos": ("position", "createdAt", "id"),
    "amenities": ("label", "id"),
}
type PropertyType = Literal[
    "apartment", "house", "condo", "townhouse", "hotel", "commercial", "land", "other"
]
type PropertyStatus = Literal["draft", "active", "inactive", "archived"]
type PropertyChild = Literal["units", "photos", "amenities"]
Address = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)
]
City = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)
]
Country = Annotated[
    str,
    StringConstraints(strip_whitespace=True, pattern=r"^[A-Za-z]{2}$", to_upper=True),
]
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
Integer = Annotated[int, Field(strict=True, ge=-(2**31), le=2**31 - 1)]
Count = Annotated[int, Field(strict=True, ge=0, le=2**31 - 1)]


class PropertyPatch(BaseModel):
    name: Address | None = None
    description: str | None = None
    type: PropertyType | None = None
    status: PropertyStatus | None = None
    addressLine1: Address | None = None
    addressLine2: Annotated[str, StringConstraints(max_length=255)] | None = None
    city: City | None = None
    region: Annotated[str, StringConstraints(max_length=120)] | None = None
    postalCode: Annotated[str, StringConstraints(max_length=32)] | None = None
    countryCode: Country | None = None
    latitude: Annotated[float, Field(strict=True, ge=-90, le=90)] | None = None
    longitude: Annotated[float, Field(strict=True, ge=-180, le=180)] | None = None
    coverImageUrl: str | None = None

    @field_validator(
        "name", "type", "status", "addressLine1", "city", "countryCode", mode="before"
    )
    @classmethod
    def non_nullable(cls, value: object) -> object:
        if value is None:
            raise ValueError("This property field requires a value")
        return value


class PropertyUnitInput(BaseModel):
    name: City
    description: str | None = None
    floor: Integer | None = None
    bedrooms: Count | None = None
    bathrooms: Count | None = None
    maxOccupancy: Count | None = None
    areaSquareMetres: (
        Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)] | None
    ) = None
    isAvailable: Annotated[bool, Field(strict=True)] = True


class PropertyPhotoInput(BaseModel):
    url: Text
    caption: str | None = None
    position: Integer = 0


class PropertyAmenityInput(BaseModel):
    code: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=64, to_lower=True
        ),
    ]
    label: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)
    ]


def _not_found() -> ApiError:
    return ApiError(404, "property.error.notFound", "Property not found")


def _page(raw: str | None, default: int, maximum: int) -> int:
    digits = re.match(r"[+-]?[0-9]+", (raw or "").lstrip())
    return min(maximum, max(1, (int(digits[0][:22]) or default) if digits else default))


def _child_row(kind: PropertyChild, row: Row) -> Row:
    return {**row, "isAvailable": bool(row["isAvailable"])} if kind == "units" else row


class Properties:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def list_properties(
        self,
        user_id: str | None,
        *,
        status: str | None,
        type_: str | None,
        city: str | None,
        page: int,
        per_page: int,
    ) -> Row:
        filters: Row = {"deletedAt": None, "status": "active"}
        if user_id and status and status != "active":
            filters.update(status=status, ownerId=user_id)
        if type_:
            filters["type"] = type_
        if city:
            filters["city"] = city
        rows = await self.store.find_many(
            _TABLE,
            order_by=(("createdAt", True), ("id", False)),
            limit=per_page,
            offset=(page - 1) * per_page,
            **filters,
        )
        return {"data": rows, "page": page, "perPage": per_page}

    async def _row(self, property_id: str, *, lock: bool = False) -> Row:
        identifier = resource_id(property_id)
        find = self.store.find_one_for_update if lock else self.store.find_one
        row = await find(_TABLE, id=identifier, deletedAt=None) if identifier else None
        if row is None:
            raise _not_found()
        return row

    async def read(self, property_id: str, viewer: str | None) -> Row:
        row = await self._row(property_id)
        if row["status"] != "active" and (viewer is None or row["ownerId"] != viewer):
            raise _not_found()
        return row

    async def _owned(self, property_id: str, user_id: str) -> Row:
        row = await self._row(property_id, lock=True)
        if row["ownerId"] != user_id:
            raise ApiError(
                403,
                "property.error.forbidden",
                "You do not have access to this property",
            )
        return row

    async def create(self, user_id: str, body: PropertyPatch) -> Row:
        name = body.name
        if not name:
            raise ApiError(
                400, "property.error.nameRequired", "Property name is required"
            )
        if not (body.addressLine1 and body.city and body.countryCode):
            raise ApiError(
                400,
                "property.error.addressRequired",
                "Address line 1, city, and country code are required",
            )
        base = slugify(name, max_length=_MAX_SLUG)
        if not base:
            raise ApiError(
                400, "property.error.invalidName", "Property name is invalid"
            )

        def bounded(candidate: str) -> str:
            suffix = candidate[len(base) :]
            return base[: _MAX_SLUG - len(suffix)].rstrip("-") + suffix

        async def taken(candidate: str) -> bool:
            return (
                await self.store.find_one(_TABLE, slug=bounded(candidate)) is not None
            )

        async with self.store.transaction():
            await self.store.lock_key("property:allocate-slug")
            slug = bounded(await unique_slug(name, taken, max_length=_MAX_SLUG))
            return await self.store.create(
                _TABLE,
                {
                    **body.model_dump(exclude_unset=True),
                    "ownerId": user_id,
                    "slug": slug,
                },
            )

    async def update(self, property_id: str, user_id: str, changes: Row) -> Row:
        async with self.store.transaction():
            row = await self._owned(property_id, user_id)
            current = await self.store.update(
                _TABLE, changes, id=row["id"], deletedAt=None
            )
        assert current is not None
        return current

    async def list_children(
        self, property_id: str, viewer: str | None, kind: PropertyChild
    ) -> list[Row]:
        row = await self.read(property_id, viewer)
        rows = await self.store.find_many(
            f"property_{kind}",
            order_by=_CHILD_ORDERS[kind],
            limit=None,
            propertyId=row["id"],
        )
        return [_child_row(kind, row) for row in rows]

    async def create_child(
        self,
        property_id: str,
        user_id: str,
        kind: PropertyChild,
        body: PropertyAmenityInput | PropertyPhotoInput | PropertyUnitInput,
    ) -> Row:
        async with self.store.transaction():
            property_ = await self._owned(property_id, user_id)
            identifier = property_["id"]
            table = f"property_{kind}"
            if isinstance(body, PropertyAmenityInput) and await self.store.find_one(
                table, propertyId=identifier, code=body.code
            ):
                raise ApiError(
                    409,
                    "property.error.amenityExists",
                    "Amenity with this code already exists for this property",
                )
            row = await self.store.create(
                table, {**body.model_dump(), "propertyId": identifier}
            )
            if kind == "units":
                count = await self.store.count(table, propertyId=identifier)
                await self.store.update(
                    _TABLE,
                    {"unitCount": count, "updatedAt": datetime.now(UTC)},
                    id=identifier,
                )
            return _child_row(kind, row)


class PropertyRoutes:
    def __init__(self, properties: Properties, sessions: Sessions) -> None:
        self.properties, self.sessions = properties, sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/properties")
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("/{id}", self.read, methods=["GET"])
        router.add_api_route("/{id}", self.update, methods=["PATCH"])
        router.add_api_route("/{id}", self.delete, methods=["DELETE"], status_code=204)
        router.add_api_route("/{id}/units", self.list_units, methods=["GET"])
        router.add_api_route("/{id}/photos", self.list_photos, methods=["GET"])
        router.add_api_route("/{id}/amenities", self.list_amenities, methods=["GET"])
        router.add_api_route(
            "/{id}/units", self.create_unit, methods=["POST"], status_code=201
        )
        router.add_api_route(
            "/{id}/photos", self.create_photo, methods=["POST"], status_code=201
        )
        router.add_api_route(
            "/{id}/amenities", self.create_amenity, methods=["POST"], status_code=201
        )
        return router

    async def list(self, request: Request) -> Response:
        query = request.query_params
        return json_response(
            await self.properties.list_properties(
                await self.sessions.viewer(request),
                status=query.get("status"),
                type_=query.get("type"),
                city=query.get("city"),
                page=_page(query.get("page"), 1, 2**31 - 1),
                per_page=_page(query.get("perPage"), 20, 100),
            )
        )

    async def read(self, request: Request, id: str) -> Response:
        return json_response(
            await self.properties.read(id, await self.sessions.viewer(request))
        )

    async def create(self, request: Request) -> Response:
        user_id = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            PropertyPatch,
            validation_key="property.error.invalidInput",
            message="Invalid property",
        )
        return json_response(await self.properties.create(user_id, body), 201)

    async def update(self, request: Request, id: str) -> Response:
        user_id = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            PropertyPatch,
            validation_key="property.error.invalidInput",
            message="Invalid property",
        )
        changes = {
            **body.model_dump(exclude_unset=True),
            "updatedAt": datetime.now(UTC),
        }
        return json_response(await self.properties.update(id, user_id, changes))

    async def delete(self, request: Request, id: str) -> Response:
        user_id = (await self.sessions.authenticate(request)).user_id
        now = datetime.now(UTC)
        await self.properties.update(id, user_id, {"deletedAt": now, "updatedAt": now})
        return Response(status_code=204)

    async def list_units(self, request: Request, id: str) -> Response:
        return json_response(
            await self.properties.list_children(
                id, await self.sessions.viewer(request), "units"
            )
        )

    async def list_photos(self, request: Request, id: str) -> Response:
        return json_response(
            await self.properties.list_children(
                id, await self.sessions.viewer(request), "photos"
            )
        )

    async def list_amenities(self, request: Request, id: str) -> Response:
        return json_response(
            await self.properties.list_children(
                id, await self.sessions.viewer(request), "amenities"
            )
        )

    async def create_unit(self, request: Request, id: str) -> Response:
        user_id = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            PropertyUnitInput,
            validation_key="property.error.unitNameRequired",
            message="Unit name is required",
        )
        return json_response(
            await self.properties.create_child(id, user_id, "units", body), 201
        )

    async def create_photo(self, request: Request, id: str) -> Response:
        user_id = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            PropertyPhotoInput,
            validation_key="property.error.photoUrlRequired",
            message="Photo URL is required",
        )
        return json_response(
            await self.properties.create_child(id, user_id, "photos", body), 201
        )

    async def create_amenity(self, request: Request, id: str) -> Response:
        user_id = (await self.sessions.authenticate(request)).user_id
        body = await parse_resource_input(
            request,
            PropertyAmenityInput,
            validation_key="property.error.amenityFieldsRequired",
            message="Amenity code and label are required",
        )
        return json_response(
            await self.properties.create_child(id, user_id, "amenities", body), 201
        )
