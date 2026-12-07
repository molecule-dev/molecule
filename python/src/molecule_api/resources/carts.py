"""Account-scoped shopping carts and server-validated coupon estimates."""

from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from typing import Any

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel

from molecule_api.database import DataStore, Row, json_object
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.rate_limit import RateLimitProvider
from molecule_api.resources.route_rate_limit import resource_rate_limit
from molecule_api.session import Sessions, resource_id

_CARTS = "carts"
_ITEMS = "cart_items"
_CENT = Decimal("0.01")
_ZERO = Decimal(0)
_MAX_PRICE = Decimal("99999999.99")
_MAX_QUANTITY = 2**31 - 1


class AddCartItemInput(BaseModel):
    productId: str | None = None
    name: str | None = None
    price: Any = None
    quantity: Any = None
    variantId: str | None = None
    image: str | None = None
    metadata: dict[str, object] | None = None


class UpdateCartItemInput(BaseModel):
    quantity: Any = None


class ApplyCouponInput(BaseModel):
    code: str | None = None


def _error(status: int, key: str, message: str) -> ApiError:
    return ApiError(status, f"cart.error.{key}", message)


def _quantity(raw: object) -> int:
    if (
        type(raw) is int or type(raw) is float and raw.is_integer()
    ) and 1 <= raw <= _MAX_QUANTITY:
        return int(raw)
    raise _error(400, "invalidQuantity", "Quantity must be an integer of at least 1")


def _money(raw: object) -> Decimal:
    if type(raw) in {int, float}:
        value = Decimal(str(raw))
        if value.is_finite() and _ZERO <= value <= _MAX_PRICE:
            return value.quantize(_CENT, rounding=ROUND_HALF_UP)
    raise _error(400, "invalidPrice", "Price must be a non-negative number")


def to_cart_item(row: Row) -> Row:
    item = {key: row[key] for key in ("id", "productId", "name", "quantity")}
    item["price"] = float(row["price"])
    for key in ("variantId", "image"):
        if row[key]:
            item[key] = row[key]
    if row["metadata"] is not None:
        metadata = json_object(row["metadata"])
        if metadata or row["metadata"] in ({}, "{}"):
            item["metadata"] = metadata
    return item


def compute_subtotal(items: list[Row]) -> Decimal:
    return sum(
        (Decimal(str(item["price"])) * item["quantity"] for item in items), _ZERO
    )


def compute_discount(coupon: Row | None, subtotal: Decimal) -> Decimal:
    if not coupon:
        return _ZERO
    try:
        value = Decimal(str(coupon["value"]))
    except (InvalidOperation, KeyError):
        return _ZERO
    if not value.is_finite() or value < _ZERO:
        return _ZERO
    if coupon.get("type") == "percentage":
        value = (subtotal * value / 100).quantize(_CENT, rounding=ROUND_HALF_UP)
    return min(subtotal, value)


def compute_tax(taxable_amount: Decimal) -> Decimal:
    # The generic cart contract applies a zero tax rate.
    return _ZERO


def assemble_cart(cart: Row, rows: list[Row]) -> Row:
    items = [to_cart_item(row) for row in rows]
    coupon = json_object(cart["coupon"])
    subtotal = compute_subtotal(items)
    discount = compute_discount(coupon, subtotal)
    tax = compute_tax(subtotal - discount)
    return {
        "id": cart["id"],
        "userId": cart["userId"],
        "items": items,
        "subtotal": float(subtotal),
        "discount": float(discount),
        "tax": float(tax),
        "total": float(subtotal - discount + tax),
        "updatedAt": cart["updatedAt"],
        **({"coupon": coupon} if coupon else {}),
    }


class Carts:
    """Serialize writes per owner while preserving existing cart IDs and snapshots."""

    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._postgresql = getattr(store.database, "provider", None) == "postgresql"

    async def _lookup(self, user_id: str) -> Row | None:
        rows = await self.store.find_many(
            _CARTS,
            userId=user_id,
            order_by=(("createdAt", False), ("id", False)),
            limit=1,
        )
        return rows[0] if rows else None

    async def _locked(self, user_id: str, *, create: bool = False) -> Row | None:
        await self.store.lock_key(f"cart:owner:{user_id}")
        current = await self._lookup(user_id)
        if current is None and create:
            return await self.store.create(_CARTS, {"userId": user_id})
        return current

    async def _snapshot(self, cart: Row) -> Row:
        rows = await self.store.find_many(
            _ITEMS,
            cartId=cart["id"],
            order_by=(("createdAt", False), ("id", False)),
            limit=None,
        )
        return assemble_cart(cart, rows)

    async def _touch(self, cart: Row, **fields: object) -> Row:
        current = await self.store.update(
            _CARTS,
            {"updatedAt": datetime.now(UTC), **fields},
            id=cart["id"],
            userId=cart["userId"],
        )
        if current is None:
            raise _error(404, "notFound", "Cart not found")
        return current

    async def get(self, user_id: str) -> Row:
        async with self.store.transaction():
            cart = await self._locked(user_id, create=True)
            assert cart is not None
            return await self._snapshot(cart)

    async def add(self, user_id: str, body: AddCartItemInput) -> Row:
        if (
            not body.productId
            or not body.name
            or body.price is None
            or body.quantity is None
        ):
            raise _error(
                400, "itemRequired", "productId, name, price, and quantity are required"
            )
        price, quantity = _money(body.price), _quantity(body.quantity)
        async with self.store.transaction():
            cart = await self._locked(user_id, create=True)
            assert cart is not None
            line = await self.store.find_one_for_update(
                _ITEMS,
                cartId=cart["id"],
                productId=body.productId,
                variantId=body.variantId or None,
            )
            if line is None:
                # This price is a cart estimate. Checkout must resolve catalog prices.
                await self.store.create(
                    _ITEMS,
                    {
                        "cartId": cart["id"],
                        "productId": body.productId,
                        "variantId": body.variantId or None,
                        "name": body.name,
                        "price": price if self._postgresql else str(price),
                        "quantity": quantity,
                        "image": body.image,
                        "metadata": body.metadata,
                    },
                )
            else:
                count = _quantity(line["quantity"] + quantity)
                await self.store.update(
                    _ITEMS, {"quantity": count}, id=line["id"], cartId=cart["id"]
                )
            return await self._snapshot(await self._touch(cart))

    async def change_item(
        self, user_id: str, item_id: str, quantity: int | None
    ) -> Row:
        identifier = resource_id(item_id)
        async with self.store.transaction():
            cart = await self._locked(user_id)
            if cart is None:
                raise _error(404, "notFound", "Cart not found")
            if identifier is None:
                raise _error(404, "itemNotFound", "Cart item not found")
            filters = {"id": identifier, "cartId": cart["id"]}
            if quantity is None:
                found = bool(await self.store.delete(_ITEMS, **filters))
            else:
                found = (
                    await self.store.update(_ITEMS, {"quantity": quantity}, **filters)
                    is not None
                )
            if not found:
                raise _error(404, "itemNotFound", "Cart item not found")
            return await self._snapshot(await self._touch(cart))

    async def clear(self, user_id: str) -> None:
        async with self.store.transaction():
            if cart := await self._locked(user_id):
                await self.store.delete(_ITEMS, cartId=cart["id"])
                await self._touch(cart, coupon=None)

    async def apply_coupon(self, user_id: str, code: str | None) -> Row:
        if not code:
            raise _error(400, "couponCodeRequired", "Coupon code is required")
        async with self.store.transaction():
            row = await self.store.find_one("coupons", code=code, active=True)
            if row is None:
                raise _error(404, "couponNotFound", "Coupon not found or inactive")
            cart = await self._locked(user_id, create=True)
            assert cart is not None
            coupon = {
                "code": row["code"],
                "type": row["type"],
                "value": float(row["value"]),
            }
            return await self._snapshot(await self._touch(cart, coupon=coupon))

    async def remove_coupon(self, user_id: str) -> Row:
        async with self.store.transaction():
            cart = await self._locked(user_id)
            if cart is None:
                raise _error(404, "notFound", "Cart not found")
            return await self._snapshot(await self._touch(cart, coupon=None))

    async def summary(self, user_id: str) -> Row:
        async with self.store.transaction():
            cart = await self._locked(user_id)
            if cart is None:
                return {"itemCount": 0, "uniqueItems": 0, "subtotal": 0, "total": 0}
            result = await self._snapshot(cart)
        return {
            "itemCount": sum(item["quantity"] for item in result["items"]),
            "uniqueItems": len(result["items"]),
            "subtotal": result["subtotal"],
            "total": result["total"],
        }


class CartRoutes:
    def __init__(
        self, carts: Carts, sessions: Sessions, rate_limit: RateLimitProvider | None
    ) -> None:
        self.carts, self.sessions, self.rate_limit = carts, sessions, rate_limit

    async def _actor(self, request: Request) -> str:
        try:
            return (await self.sessions.authenticate(request)).user_id
        except ApiError as error:
            if error.status != 401:
                raise
            raise _error(401, "unauthorized", "Unauthorized") from None

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/cart", self.get, methods=["GET"])
        router.add_api_route("/cart", self.clear, methods=["DELETE"], status_code=204)
        router.add_api_route("/cart/items", self.add, methods=["POST"], status_code=201)
        router.add_api_route("/cart/items/{itemId}", self.update, methods=["PUT"])
        router.add_api_route("/cart/items/{itemId}", self.remove, methods=["DELETE"])
        router.add_api_route("/cart/coupon", self.apply_coupon, methods=["POST"])
        router.add_api_route("/cart/coupon", self.remove_coupon, methods=["DELETE"])
        router.add_api_route("/cart/summary", self.summary, methods=["GET"])
        return router

    async def get(self, request: Request) -> Response:
        return json_response(await self.carts.get(await self._actor(request)))

    async def add(self, request: Request) -> Response:
        user = await self._actor(request)
        body = await parse_resource_input(
            request,
            AddCartItemInput,
            validation_key="cart.error.itemRequired",
            message="productId, name, price, and quantity are required",
        )
        return json_response(await self.carts.add(user, body), 201)

    async def update(self, request: Request, itemId: str) -> Response:
        user = await self._actor(request)
        body = await parse_resource_input(
            request,
            UpdateCartItemInput,
            validation_key="cart.error.invalidQuantity",
            message="Quantity must be an integer of at least 1",
        )
        return json_response(
            await self.carts.change_item(user, itemId, _quantity(body.quantity))
        )

    async def remove(self, request: Request, itemId: str) -> Response:
        return json_response(
            await self.carts.change_item(await self._actor(request), itemId, None)
        )

    async def clear(self, request: Request) -> Response:
        await self.carts.clear(await self._actor(request))
        return Response(status_code=204)

    async def apply_coupon(self, request: Request) -> Response:
        user = await self._actor(request)
        headers = await resource_rate_limit(
            self.rate_limit, "cart:coupon", request, user
        )
        try:
            body = await parse_resource_input(
                request,
                ApplyCouponInput,
                validation_key="cart.error.couponCodeRequired",
                message="Coupon code is required",
            )
            result = await self.carts.apply_coupon(user, body.code)
        except ApiError as error:
            error.headers = {**headers, **(error.headers or {})}
            raise
        response = json_response(result)
        response.headers.update(headers)
        return response

    async def remove_coupon(self, request: Request) -> Response:
        return json_response(await self.carts.remove_coupon(await self._actor(request)))

    async def summary(self, request: Request) -> Response:
        return json_response(await self.carts.summary(await self._actor(request)))
