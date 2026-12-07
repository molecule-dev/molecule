"""Public catalog reads and administrator-controlled products and variants."""

import re
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints, field_validator

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.permissions import Permissions
from molecule_api.resources.access import can_manage
from molecule_api.session import Sessions, resource_id
from molecule_api.slug import slugify, unique_slug

PRODUCT_PERMISSION_ACTION = "manage"
PRODUCT_PERMISSION_RESOURCE = "product"
PRODUCT_ADMIN_PERMISSION = "product:manage"

_PRODUCTS = "products"
_VARIANTS = "product_variants"
_MAX_SLUG = 255
_INTEGER = re.compile(r"^\s*([+-]?[0-9]+)")
type ProductStatus = Literal["draft", "active", "archived"]
Name = Annotated[str, StringConstraints(max_length=255)]
Sku = Annotated[str, StringConstraints(max_length=100)]
Cents = Annotated[int, Field(strict=True, ge=0, le=2**53 - 1)]
Count = Annotated[int, Field(strict=True, ge=0, le=2**31 - 1)]
Currency = Annotated[str, StringConstraints(min_length=3, max_length=3)]


class CreateProductInput(BaseModel):
    name: Name | None = None
    description: str | None = None
    price: Annotated[int, Field(strict=True)] | None = None
    currency: Currency | None = None
    status: ProductStatus | None = None
    imageUrl: str | None = None
    sku: Sku | None = None
    inventory: Count | None = None


class UpdateProductInput(CreateProductInput):
    price: Cents | None = None

    @field_validator("name", "price", "currency", "status", mode="before")
    @classmethod
    def no_explicit_null(cls, value: object) -> object:
        if value is None:
            raise ValueError("This catalog field requires a value")
        return value


class CreateVariantInput(BaseModel):
    name: Name | None = None
    sku: Sku | None = None
    price: Cents | None = None
    inventory: Count | None = None


def _not_found() -> ApiError:
    return ApiError(404, "product.error.notFound", "Product not found")


def _numeric_query(raw: str, default: int) -> int:
    match = _INTEGER.match(raw)
    if match is None:
        return default
    try:
        parsed = int(match[1])
    except ValueError:
        return default
    return min(2**31 - 1, max(1, parsed or default))


class Products:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def list_products(
        self, page: int, per_page: int, status: str | None
    ) -> list[Row]:
        filters: Row = {"deletedAt": None}
        if status:
            filters["status"] = status
        return await self.store.find_many(
            _PRODUCTS,
            order_by=(("createdAt", True), ("id", False)),
            limit=per_page,
            offset=(page - 1) * per_page,
            **filters,
        )

    async def read(self, product_id: str) -> Row:
        identifier = resource_id(product_id)
        if not identifier:
            raise _not_found()
        row = await self.store.find_one(_PRODUCTS, id=identifier, deletedAt=None)
        if row is None:
            raise _not_found()
        return row

    async def create(self, body: CreateProductInput) -> Row:
        name = (body.name or "").strip()
        if not name:
            raise ApiError(
                400, "product.error.nameRequired", "Product name is required"
            )
        if body.price is None or not 0 <= body.price <= 2**53 - 1:
            raise ApiError(
                400, "product.error.invalidPrice", "A valid price is required"
            )
        base = slugify(name, max_length=_MAX_SLUG)
        if not base:
            raise ApiError(400, "product.error.invalidName", "Product name is invalid")

        def limit_slug(candidate: str) -> str:
            if len(candidate) <= _MAX_SLUG:
                return candidate
            suffix = candidate[len(base) :]
            return base[: _MAX_SLUG - len(suffix)].rstrip("-") + suffix

        async def taken(candidate: str) -> bool:
            return (
                await self.store.find_one(_PRODUCTS, slug=limit_slug(candidate))
                is not None
            )

        async with self.store.transaction():
            await self.store.lock_key("product:allocate-slug")
            slug = limit_slug(await unique_slug(name, taken, max_length=_MAX_SLUG))
            return await self.store.create(
                _PRODUCTS,
                {
                    **body.model_dump(mode="json"),
                    "name": name,
                    "slug": slug,
                    "currency": body.currency or "USD",
                    "status": body.status or "draft",
                },
            )

    async def update(self, product_id: str, body: UpdateProductInput) -> Row:
        identifier = resource_id(product_id)
        if not identifier:
            raise _not_found()
        fields = body.model_dump(mode="json", exclude_unset=True)
        row = await self.store.update(
            _PRODUCTS,
            {**fields, "updatedAt": datetime.now(UTC)},
            id=identifier,
            deletedAt=None,
        )
        if row is None:
            raise _not_found()
        return row

    async def delete(self, product_id: str) -> None:
        identifier = resource_id(product_id)
        if not identifier:
            raise _not_found()
        now = datetime.now(UTC)
        deleted = await self.store.update(
            _PRODUCTS,
            {"deletedAt": now, "updatedAt": now},
            id=identifier,
            deletedAt=None,
        )
        if deleted is None:
            raise _not_found()

    async def list_variants(self, product_id: str) -> list[Row]:
        product = await self.read(product_id)
        return await self.store.find_many(
            _VARIANTS,
            order_by=(("createdAt", False), ("id", False)),
            limit=None,
            productId=product["id"],
        )

    async def create_variant(self, product_id: str, body: CreateVariantInput) -> Row:
        identifier = resource_id(product_id)
        if not identifier:
            raise _not_found()
        async with self.store.transaction():
            product = await self.store.find_one_for_update(
                _PRODUCTS, id=identifier, deletedAt=None
            )
            if product is None:
                raise _not_found()
            name = (body.name or "").strip()
            if not name:
                raise ApiError(
                    400, "product.error.variantNameRequired", "Variant name is required"
                )
            return await self.store.create(
                _VARIANTS,
                {**body.model_dump(mode="json"), "name": name, "productId": identifier},
            )


class ProductRoutes:
    def __init__(
        self, products: Products, sessions: Sessions, permissions: Permissions
    ) -> None:
        self.products, self.sessions, self.permissions = products, sessions, permissions

    async def _require_admin(self, request: Request) -> None:
        session = await self.sessions.authenticate(request)
        if not await can_manage(session, self.permissions, PRODUCT_PERMISSION_RESOURCE):
            raise ApiError(
                403,
                "product.error.forbidden",
                "Admin access required to manage products",
            )

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/products", self.list, methods=["GET"])
        router.add_api_route(
            "/products", self.create, methods=["POST"], status_code=201
        )
        router.add_api_route("/products/{id}", self.read, methods=["GET"])
        router.add_api_route("/products/{id}", self.update, methods=["PATCH"])
        router.add_api_route(
            "/products/{id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route(
            "/products/{id}/variants", self.list_variants, methods=["GET"]
        )
        router.add_api_route(
            "/products/{id}/variants",
            self.create_variant,
            methods=["POST"],
            status_code=201,
        )
        return router

    async def list(self, request: Request) -> Response:
        page = _numeric_query(request.query_params.get("page", ""), 1)
        per_page = min(100, _numeric_query(request.query_params.get("perPage", ""), 20))
        records = await self.products.list_products(
            page, per_page, request.query_params.get("status")
        )
        return json_response({"data": records, "page": page, "perPage": per_page})

    async def read(self, id: str) -> Response:
        return json_response(await self.products.read(id))

    async def create(self, request: Request) -> Response:
        await self._require_admin(request)
        body = await parse_resource_input(
            request,
            CreateProductInput,
            validation_key="product.error.invalidInput",
            message="Invalid product data",
        )
        return json_response(await self.products.create(body), 201)

    async def update(self, request: Request, id: str) -> Response:
        await self._require_admin(request)
        body = await parse_resource_input(
            request,
            UpdateProductInput,
            validation_key="product.error.invalidInput",
            message="Invalid product data",
        )
        return json_response(await self.products.update(id, body))

    async def delete(self, request: Request, id: str) -> Response:
        await self._require_admin(request)
        await self.products.delete(id)
        return Response(status_code=204)

    async def list_variants(self, id: str) -> Response:
        return json_response(await self.products.list_variants(id))

    async def create_variant(self, request: Request, id: str) -> Response:
        await self._require_admin(request)
        body = await parse_resource_input(
            request,
            CreateVariantInput,
            validation_key="product.error.invalidInput",
            message="Invalid product variant data",
        )
        return json_response(await self.products.create_variant(id, body), 201)
