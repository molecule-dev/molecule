"""Buyer orders, catalog pricing, and authorized merchant lifecycle changes."""

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from inspect import isawaitable
from math import isfinite
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, StringConstraints

from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore, Row, json_object
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.session import Sessions, resource_id

type OrderStatus = Literal[
    "pending",
    "confirmed",
    "processing",
    "shipped",
    "delivered",
    "cancelled",
    "refunded",
]
type OrderMerchantAuthorizer = Callable[
    [Row, str, Request | None], bool | Awaitable[bool]
]

_ORDER = "orders"
_ITEM = "order_items"
_EVENT = "order_events"
_AUTHORIZE = "order-merchant-authorizer"
_ZERO = Decimal("0.00")
_CENT = Decimal("0.01")
_MAX_AMOUNT = Decimal("9999999999.99")
_MAX_INTEGER = 2**31 - 1
_VALID = {
    "pending": ("confirmed", "cancelled"),
    "confirmed": ("processing", "cancelled"),
    "processing": ("shipped", "cancelled"),
    "shipped": ("delivered",),
    "delivered": ("refunded",),
    "cancelled": (),
    "refunded": (),
}
ORDER_STATUSES = tuple(_VALID)
MERCHANT_STATES = ("confirmed", "processing", "shipped", "delivered", "refunded")
STATUS_TRANSITIONS = _VALID
BUYER_ALLOWED_TRANSITIONS = {
    status: ("cancelled",) if status == "pending" else () for status in ORDER_STATUSES
}
ORDER_ITEMS_IN_ORDER = (("position", False), ("id", False))
CatalogField = Annotated[str, StringConstraints(max_length=255)]


class CreateOrderItemInput(BaseModel):
    productId: CatalogField | None = None
    variantId: CatalogField | None = None
    name: CatalogField | None = None
    price: Any = None
    quantity: Any = None
    image: str | None = None


class CreateOrderInput(BaseModel):
    items: list[CreateOrderItemInput] | None = None
    shippingAddress: dict[str, object] | None = None
    billingAddress: dict[str, object] | None = None
    paymentId: CatalogField | None = None
    notes: str | None = None
    discount: Any = None
    shipping: Any = None
    tax: Any = None


class UpdateOrderStatusInput(BaseModel):
    status: OrderStatus
    metadata: dict[str, object] | None = None


class CancelOrderInput(BaseModel):
    reason: str | None = None


class RefundOrderInput(CancelOrderInput):
    amount: Any = None


def _error(status: int, key: str, message: str) -> ApiError:
    return ApiError(status, f"order.error.{key}", message)


def _money(value: object) -> Decimal | None:
    if type(value) not in {int, float, Decimal}:
        return None
    amount = Decimal(str(value))
    if not amount.is_finite() or not _ZERO <= amount <= _MAX_AMOUNT:
        return None
    return amount.quantize(_CENT, rounding=ROUND_HALF_UP)


def compute_subtotal(items: list[Row]) -> Decimal:
    return sum(
        (Decimal(str(item["price"])) * item["quantity"] for item in items), _ZERO
    )


def to_order_item(row: Row) -> Row:
    item = {key: row[key] for key in ("id", "productId", "name", "quantity")}
    item["price"] = float(row["price"])
    item.update({key: row[key] for key in ("variantId", "image") if row[key]})
    return item


def to_order_event(row: Row) -> Row:
    event = {key: row[key] for key in ("id", "orderId", "status", "createdAt")}
    metadata = json_object(row["metadata"])
    if metadata or row["metadata"] in ({}, "{}"):
        event["metadata"] = metadata
    return event


def assemble_order(row: Row, items: list[Row]) -> Row:
    order = {
        key: row[key] for key in ("id", "userId", "status", "createdAt", "updatedAt")
    }
    order.update(
        {
            key: float(row[key])
            for key in ("subtotal", "tax", "shipping", "discount", "total")
        }
    )
    order.update({key: row[key] for key in ("paymentId", "notes") if row[key]})
    for key in ("shippingAddress", "billingAddress"):
        address = json_object(row[key])
        if address or row[key] in ({}, "{}"):
            order[key] = address
    order["items"] = [to_order_item(item) for item in items]
    return order


def set_order_merchant_authorizer(
    bonds: BondRegistry, authorizer: OrderMerchantAuthorizer | None
) -> None:
    if authorizer is None:
        bonds.unbond(_AUTHORIZE)
    else:
        bonds.bond(_AUTHORIZE, authorizer)


def get_order_merchant_authorizer(
    bonds: BondRegistry,
) -> OrderMerchantAuthorizer | None:
    provider = bonds.get(_AUTHORIZE)
    return provider if callable(provider) else None


async def can_drive_order_lifecycle(
    bonds: BondRegistry,
    row: Row,
    user_id: str,
    request: Request | None = None,
) -> bool:
    authorizer = get_order_merchant_authorizer(bonds)
    if authorizer is None:
        return False
    decision = authorizer(dict(row), user_id, request)
    return (await decision if isawaitable(decision) else decision) is True


class Orders:
    def __init__(self, store: DataStore, bonds: BondRegistry) -> None:
        self.store, self.bonds = store, bonds
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    async def migrate_item_positions(self) -> None:
        database = self.store.database
        async with self.store.transaction():
            await self.store.lock_key("order:item-position-schema")
            if self._sqlite:
                result = await database.query('PRAGMA table_info("order_items")')
                if any(column["name"] == "position" for column in result.rows):
                    return
                clause = "ADD COLUMN"
            else:
                clause = "ADD COLUMN IF NOT EXISTS"
            await database.query(
                f'ALTER TABLE "order_items" {clause} "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)'
            )

    def _stored(self, amount: Decimal) -> Decimal | str:
        return str(amount) if self._sqlite else amount

    async def _catalog_table(self, name: str) -> bool:
        if self._sqlite:
            rows = await self.store.database.query(
                "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = $1",
                (name,),
            )
            return bool(rows.rows)
        rows = await self.store.database.query(
            "SELECT to_regclass($1) IS NOT NULL AS available", (name,)
        )
        return bool(rows.rows[0]["available"])

    async def _prices(self, items: list[Row]) -> list[Row]:
        if not await self._catalog_table("products"):
            return items
        variants_available = await self._catalog_table("product_variants")
        products: dict[str, Row | None] = {}
        variants: dict[tuple[str, str], Row | None] = {}
        for item in items:
            product_id = resource_id(item["productId"])
            product = None
            if product_id is not None:
                if product_id not in products:
                    products[product_id] = await self.store.find_one(
                        "products", id=product_id
                    )
                product = products[product_id]
            if product is None or product.get("deletedAt"):
                raise _error(
                    400,
                    "unknownProduct",
                    "One or more items reference a product that is not available in the catalog",
                )
            unit_price = product.get("price")
            variant_id = resource_id(item.get("variantId"))
            if variants_available and product_id and variant_id:
                key = (product_id, variant_id)
                if key not in variants:
                    variants[key] = await self.store.find_one(
                        "product_variants", id=variant_id, productId=product_id
                    )
                variant = variants[key]
                if variant is not None and variant.get("price") is not None:
                    unit_price = variant["price"]
            price = _money(unit_price)
            if price is None:
                raise _error(
                    400,
                    "unknownProduct",
                    "One or more items reference a product that is not available in the catalog",
                )
            item["price"] = price
        return items

    async def _snapshot(self, row: Row) -> Row:
        items = await self.store.find_many(
            _ITEM, orderId=row["id"], order_by=ORDER_ITEMS_IN_ORDER, limit=None
        )
        return assemble_order(row, items)

    async def _row(self, order_id: str, *, lock: bool = False) -> Row:
        identifier = resource_id(order_id)
        read = self.store.find_one_for_update if lock else self.store.find_one
        row = await read(_ORDER, id=identifier) if identifier else None
        if row is None:
            raise _error(404, "notFound", "Order not found")
        return row

    @staticmethod
    def _require_buyer(row: Row, user_id: str) -> None:
        if str(row["userId"]) != user_id:
            raise _error(403, "forbidden", "You do not have access to this order")

    async def _require_merchant(
        self, row: Row, user_id: str, request: Request | None
    ) -> None:
        if not await can_drive_order_lifecycle(self.bonds, row, user_id, request):
            raise _error(
                403,
                "merchantForbidden",
                "Merchant authorization is required to manage this order",
            )

    async def _event(
        self,
        order_id: str,
        status: OrderStatus,
        now: datetime,
        metadata: Row | None = None,
    ) -> None:
        await self.store.create(
            _EVENT,
            {
                "orderId": order_id,
                "status": status,
                "metadata": metadata,
                "createdAt": now,
            },
        )

    async def create(self, user_id: str, body: CreateOrderInput) -> Row:
        if not body.items:
            raise _error(400, "itemsRequired", "At least one item is required")
        items = []
        for item in body.items:
            quantity = item.quantity
            valid_quantity = (
                type(quantity) is int
                or type(quantity) is float
                and quantity.is_integer()
            ) and 1 <= quantity <= _MAX_INTEGER
            price = _money(item.price)
            if (
                not item.productId
                or not item.name
                or not valid_quantity
                or price is None
            ):
                raise _error(
                    400,
                    "invalidItem",
                    "Each item must have productId, name, a non-negative price, and an integer quantity >= 1",
                )
            items.append(
                {
                    **item.model_dump(mode="json"),
                    "price": price,
                    "quantity": int(quantity),
                }
            )
        amounts = {
            key: _money(value if value is not None else 0)
            for key, value in (
                ("discount", body.discount),
                ("tax", body.tax),
                ("shipping", body.shipping),
            )
        }
        if any(value is None for value in amounts.values()):
            raise _error(
                400,
                "invalidAmounts",
                "discount, tax, and shipping must be non-negative",
            )
        discount, tax, shipping = (
            amounts[key] or _ZERO for key in ("discount", "tax", "shipping")
        )
        async with self.store.transaction():
            items = await self._prices(items)
            subtotal = compute_subtotal(items)
            total = subtotal - discount + tax + shipping
            if subtotal > _MAX_AMOUNT or abs(total) > _MAX_AMOUNT:
                raise _error(
                    400,
                    "invalidAmounts",
                    "The order amounts exceed the supported range",
                )
            now = datetime.now(UTC)
            row = await self.store.create(
                _ORDER,
                {
                    "userId": user_id,
                    "status": "pending",
                    "subtotal": self._stored(subtotal),
                    "discount": self._stored(discount),
                    "tax": self._stored(tax),
                    "shipping": self._stored(shipping),
                    "total": self._stored(total),
                    "shippingAddress": body.shippingAddress,
                    "billingAddress": body.billingAddress,
                    "paymentId": body.paymentId,
                    "notes": body.notes,
                    "createdAt": now,
                    "updatedAt": now,
                },
            )
            lines = []
            for position, line in enumerate(items):
                lines.append(
                    await self.store.create(
                        _ITEM,
                        {
                            **line,
                            "price": self._stored(line["price"]),
                            "orderId": row["id"],
                            "position": position,
                        },
                    )
                )
            await self._event(row["id"], "pending", now)
            return assemble_order(row, lines)

    async def read(self, order_id: str, user_id: str) -> Row:
        row = await self._row(order_id)
        self._require_buyer(row, user_id)
        return await self._snapshot(row)

    async def history(self, order_id: str, user_id: str) -> list[Row]:
        row = await self._row(order_id)
        self._require_buyer(row, user_id)
        events = await self.store.find_many(
            _EVENT,
            orderId=row["id"],
            order_by=(("createdAt", False), ("id", False)),
            limit=None,
        )
        return [to_order_event(event) for event in events]

    async def list_orders(
        self, user_id: str, status: str | None, page: int, limit: int
    ) -> Row:
        filters: Row = {"userId": user_id}
        if status:
            filters["status"] = status
        rows = await self.store.find_many(
            _ORDER,
            order_by=(("createdAt", True), ("id", False)),
            limit=limit,
            offset=(page - 1) * limit,
            **filters,
        )
        return {
            "data": [await self._snapshot(row) for row in rows],
            "total": await self.store.count(_ORDER, **filters),
            "page": page,
            "limit": limit,
        }

    async def _update_status(
        self, row: Row, status: OrderStatus, metadata: Row | None
    ) -> Row:
        previous = row["updatedAt"]
        latest = (
            datetime.fromisoformat(previous) if isinstance(previous, str) else previous
        )
        if latest.tzinfo is None:
            latest = latest.replace(tzinfo=UTC)
        now = max(datetime.now(UTC), latest + timedelta(milliseconds=1))
        current = await self.store.update(
            _ORDER, {"status": status, "updatedAt": now}, id=row["id"]
        )
        if current is None:
            raise _error(404, "notFound", "Order not found")
        await self._event(row["id"], status, now, metadata)
        return current

    async def transition(
        self,
        order_id: str,
        user_id: str,
        status: OrderStatus,
        request: Request | None,
        *,
        metadata: Row | None = None,
        cancelling: bool = False,
    ) -> Row:
        async with self.store.transaction():
            row = await self._row(order_id, lock=True)
            state = row["status"]
            if status in BUYER_ALLOWED_TRANSITIONS.get(state, ()):
                self._require_buyer(row, user_id)
            else:
                await self._require_merchant(row, user_id, request)
            if status not in STATUS_TRANSITIONS.get(state, ()):
                if cancelling:
                    raise _error(
                        409,
                        "cannotCancel",
                        f"Order cannot be cancelled from '{state}' status",
                    )
                raise _error(
                    409,
                    "invalidTransition",
                    f"Cannot transition from '{state}' to '{status}'",
                )
            return await self._snapshot(
                await self._update_status(row, status, metadata)
            )

    async def refund(
        self,
        order_id: str,
        user_id: str,
        body: RefundOrderInput,
        request: Request | None,
    ) -> Row:
        async with self.store.transaction():
            row = await self._row(order_id, lock=True)
            await self._require_merchant(row, user_id, request)
            state = row["status"]
            if "refunded" not in STATUS_TRANSITIONS.get(state, ()):
                raise _error(
                    409,
                    "cannotRefund",
                    f"Order cannot be refunded from '{state}' status",
                )
            total = Decimal(str(row["total"]))
            amount = total if body.amount is None else _money(body.amount)
            if amount is None or not _ZERO < amount <= total:
                raise _error(
                    400,
                    "invalidRefundAmount",
                    "Refund amount must be between 0 and the order total",
                )
            metadata: Row = {"amount": float(amount)}
            if body.reason:
                metadata["reason"] = body.reason
            updated = await self._update_status(row, "refunded", metadata)
            return {
                "orderId": row["id"],
                "amount": float(amount),
                "status": "refunded",
                "refundedAt": updated["updatedAt"],
            }


def _positive(raw: str | None, default: int, maximum: int) -> int:
    try:
        value = float(raw or 0)
    except ValueError:
        return default
    return max(1, min(maximum, int(value))) if isfinite(value) and value else default


async def _optional[T: BaseModel](request: Request, model: type[T], key: str) -> T:
    if not (await request.body()).strip():
        return model()
    return await parse_resource_input(
        request,
        model,
        validation_key=f"order.error.{key}",
        message="Invalid order data",
    )


class OrderRoutes:
    def __init__(self, orders: Orders, sessions: Sessions) -> None:
        self.orders, self.sessions = orders, sessions

    async def _actor(self, request: Request) -> str:
        try:
            return (await self.sessions.authenticate(request)).user_id
        except ApiError as error:
            if error.status != 401:
                raise
            raise _error(401, "unauthorized", "Unauthorized") from None

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/orders", self.create, methods=["POST"], status_code=201)
        router.add_api_route("/orders", self.list, methods=["GET"])
        router.add_api_route("/orders/{id}", self.read, methods=["GET"])
        router.add_api_route("/orders/{id}/status", self.update_status, methods=["PUT"])
        router.add_api_route("/orders/{id}/cancel", self.cancel, methods=["POST"])
        router.add_api_route("/orders/{id}/refund", self.refund, methods=["POST"])
        router.add_api_route("/orders/{id}/history", self.history, methods=["GET"])
        return router

    async def create(self, request: Request) -> Response:
        actor = await self._actor(request)
        body = await parse_resource_input(
            request,
            CreateOrderInput,
            validation_key="order.error.invalidItem",
            message="Invalid order data",
        )
        return json_response(await self.orders.create(actor, body), 201)

    async def list(self, request: Request) -> Response:
        actor = await self._actor(request)
        page = _positive(request.query_params.get("page"), 1, _MAX_INTEGER)
        limit = _positive(request.query_params.get("limit"), 20, 100)
        return json_response(
            await self.orders.list_orders(
                actor, request.query_params.get("status"), page, limit
            )
        )

    async def read(self, request: Request, id: str) -> Response:
        return json_response(await self.orders.read(id, await self._actor(request)))

    async def history(self, request: Request, id: str) -> Response:
        return json_response(await self.orders.history(id, await self._actor(request)))

    async def update_status(self, request: Request, id: str) -> Response:
        actor = await self._actor(request)
        body = await parse_resource_input(
            request,
            UpdateOrderStatusInput,
            validation_key="order.error.invalidStatus",
            message="Invalid order status",
        )
        return json_response(
            await self.orders.transition(
                id, actor, body.status, request, metadata=body.metadata
            )
        )

    async def cancel(self, request: Request, id: str) -> Response:
        actor = await self._actor(request)
        body = await _optional(request, CancelOrderInput, "invalidInput")
        metadata = {"reason": body.reason} if body.reason else None
        return json_response(
            await self.orders.transition(
                id, actor, "cancelled", request, metadata=metadata, cancelling=True
            )
        )

    async def refund(self, request: Request, id: str) -> Response:
        actor = await self._actor(request)
        body = await _optional(request, RefundOrderInput, "invalidRefundAmount")
        return json_response(await self.orders.refund(id, actor, body, request))
