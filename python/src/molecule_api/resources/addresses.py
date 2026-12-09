"""Private shipping and billing addresses with transactional default selection."""

from datetime import UTC, datetime
from functools import partial
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    Field,
    StringConstraints,
    ValidationInfo,
    field_validator,
)

from molecule_api.database import DataStore, Row
from molecule_api.http import (
    ApiError,
    json_response,
    parse_resource_input,
    resource_operation,
)
from molecule_api.session import Sessions
from molecule_api.validation import validate_utf16_limit

_TABLE = "addresses"
_DEFAULTS = {"shipping": "isDefaultShipping", "billing": "isDefaultBilling"}
AddressKind = Literal["shipping", "billing"]
AddressLine = Annotated[
    str,
    StringConstraints(min_length=1, max_length=255),
    AfterValidator(partial(validate_utf16_limit, maximum=255)),
]
AddressLabel = Annotated[
    str,
    StringConstraints(min_length=1, max_length=100),
    AfterValidator(partial(validate_utf16_limit, maximum=100)),
]
PostalCode = Annotated[
    str,
    StringConstraints(min_length=1, max_length=32),
    AfterValidator(partial(validate_utf16_limit, maximum=32)),
]
PhoneNumber = Annotated[
    str,
    StringConstraints(min_length=1, max_length=64),
    AfterValidator(partial(validate_utf16_limit, maximum=64)),
]
Country = Annotated[
    str, StringConstraints(min_length=2, max_length=2, pattern=r"^[A-Za-z]{2}$")
]


class AddressPatch(BaseModel):
    label: AddressLabel | None = None
    recipientName: AddressLine | None = None
    line1: AddressLine | None = None
    line2: AddressLine | None = None
    city: AddressLine | None = None
    region: AddressLine | None = None
    postalCode: PostalCode | None = None
    countryIso: Country | None = None
    phone: PhoneNumber | None = None
    isDefaultShipping: Annotated[bool, Field(strict=True)] | None = None
    isDefaultBilling: Annotated[bool, Field(strict=True)] | None = None

    @field_validator("*", mode="before")
    @classmethod
    def reject_nulls(cls, value: object, _info: ValidationInfo) -> object:
        if value is None:
            raise ValueError("An explicitly supplied field must contain a value")
        return value


class AddressCreate(AddressPatch):
    recipientName: AddressLine
    line1: AddressLine
    city: AddressLine
    postalCode: PostalCode
    countryIso: Country


class DefaultAddressInput(BaseModel):
    kind: AddressKind


def _address(row: Row) -> Row:
    return {
        **row,
        "isDefaultShipping": bool(row["isDefaultShipping"]),
        "isDefaultBilling": bool(row["isDefaultBilling"]),
    }


def _normalized(fields: Row) -> Row:
    value = fields.get("countryIso")
    return {**fields, "countryIso": value.upper()} if isinstance(value, str) else fields


class Addresses:
    """Keep addresses scoped to their owners through the active database bond."""

    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def create(self, user_id: str, fields: Row) -> Row:
        async with self.store.transaction():
            await self.store.lock_key(f"molecule-addresses:{user_id}")
            await self._clear_defaults(user_id, fields)
            row = await self.store.create(
                _TABLE, {**_normalized(fields), "userId": user_id}
            )
            return _address(row)

    async def list(self, user_id: str) -> list[Row]:
        rows = await self.store.find_many(
            _TABLE,
            order_by=("isDefaultShipping", "isDefaultBilling", "createdAt"),
            descending=True,
            limit=None,
            userId=user_id,
        )
        return [_address(row) for row in rows]

    async def get(self, user_id: str, address_id: str) -> Row | None:
        row = await self.store.find_one(_TABLE, id=address_id, userId=user_id)
        return _address(row) if row is not None else None

    async def update(self, user_id: str, address_id: str, patch: Row) -> Row | None:
        async with self.store.transaction():
            await self.store.lock_key(f"molecule-addresses:{user_id}")
            if not await self.store.find_one_for_update(
                _TABLE, id=address_id, userId=user_id
            ):
                return None
            await self._clear_defaults(user_id, patch)
            fields = _normalized(patch)
            if fields:
                fields = {**fields, "updatedAt": datetime.now(UTC)}
            row = await self.store.update(_TABLE, fields, id=address_id, userId=user_id)
            return _address(row) if row is not None else None

    async def delete(self, user_id: str, address_id: str) -> bool:
        return bool(await self.store.delete(_TABLE, id=address_id, userId=user_id))

    async def count(self, user_id: str) -> int:
        return await self.store.count(_TABLE, userId=user_id)

    async def get_default(self, user_id: str, kind: AddressKind) -> Row | None:
        row = await self.store.find_one(
            _TABLE, userId=user_id, **{_DEFAULTS[kind]: True}
        )
        return _address(row) if row is not None else None

    async def set_default(
        self, user_id: str, address_id: str, kind: AddressKind
    ) -> bool:
        return (
            await self.update(user_id, address_id, {_DEFAULTS[kind]: True}) is not None
        )

    async def _clear_defaults(self, user_id: str, fields: Row) -> None:
        for field in _DEFAULTS.values():
            if fields.get(field) is True:
                await self.store.update(
                    _TABLE, {field: False}, userId=user_id, **{field: True}
                )


class AddressRoutes:
    """Expose authenticated address create, read, and default operations."""

    def __init__(self, addresses: Addresses, sessions: Sessions) -> None:
        self.addresses = addresses
        self.sessions = sessions

    def router(self) -> APIRouter:
        router = APIRouter(prefix="/addresses")
        router.add_api_route("", self.list, methods=["GET"])
        router.add_api_route("", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/{address_id}", self.read, methods=["GET"])
        router.add_api_route("/{address_id}", self.update, methods=["PATCH"])
        router.add_api_route(
            "/{address_id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/{address_id}/default", self.set_default, methods=["POST"], status_code=204
        )
        return router

    async def _owner(self, request: Request) -> str:
        return (await self.sessions.authenticate(request)).user_id

    @staticmethod
    async def _parse[Input: BaseModel](request: Request, model: type[Input]) -> Input:
        return await parse_resource_input(
            request,
            model,
            validation_key="address.error.validationFailed",
            message="Invalid address.",
            report_fields=True,
        )

    @staticmethod
    def _missing() -> ApiError:
        return ApiError(404, "address.error.notFound", "Address not found")

    async def create(self, request: Request) -> Response:
        user = await self._owner(request)
        body = await self._parse(request, AddressCreate)
        with resource_operation(
            "address.error.createFailed", "Failed to create address"
        ):
            result = await self.addresses.create(
                user, body.model_dump(exclude_unset=True)
            )
        return json_response(result, 201)

    async def list(self, request: Request) -> Response:
        user = await self._owner(request)
        with resource_operation("address.error.listFailed", "Failed to list addresses"):
            results = await self.addresses.list(user)
        return json_response({"data": results})

    async def read(self, request: Request, address_id: str) -> Response:
        user = await self._owner(request)
        with resource_operation("address.error.readFailed", "Failed to read address"):
            result = await self.addresses.get(user, address_id)
        if result is None:
            raise self._missing()
        return json_response(result)

    async def update(self, request: Request, address_id: str) -> Response:
        user = await self._owner(request)
        body = await self._parse(request, AddressPatch)
        with resource_operation(
            "address.error.updateFailed", "Failed to update address"
        ):
            result = await self.addresses.update(
                user, address_id, body.model_dump(exclude_unset=True)
            )
        if result is None:
            raise self._missing()
        return json_response(result)

    async def set_default(self, request: Request, address_id: str) -> Response:
        user = await self._owner(request)
        body = await self._parse(request, DefaultAddressInput)
        with resource_operation(
            "address.error.setDefaultFailed", "Failed to set default address"
        ):
            changed = await self.addresses.set_default(user, address_id, body.kind)
        if not changed:
            raise self._missing()
        return Response(status_code=204)

    async def delete(self, request: Request, address_id: str) -> Response:
        user = await self._owner(request)
        with resource_operation(
            "address.error.deleteFailed", "Failed to delete address"
        ):
            deleted = await self.addresses.delete(user, address_id)
        if not deleted:
            raise self._missing()
        return Response(status_code=204)
