"""Inventory stock, owner-bound reservations, and stock movement history."""

import json
from datetime import UTC, datetime
from math import isfinite
from typing import Annotated, Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, Field, StringConstraints, ValidationError

from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.session import Session, Sessions, resource_id

INVENTORY_ADMIN_PERMISSION = "inventory:manage"
_STOCK = "inventory_stock"
_RESERVATIONS = "inventory_reservations"
_MOVEMENTS = "inventory_movements"
_MAX_STOCK = 2**31 - 1
type AdjustmentType = Literal["add", "remove", "set"]
type MovementType = Literal["adjustment", "reservation", "release", "confirmation"]
Quantity = Annotated[int, Field(strict=True, ge=-_MAX_STOCK, le=_MAX_STOCK)]
ExternalID = Annotated[str, StringConstraints(min_length=1)]


class StockAdjustment(BaseModel):
    type: AdjustmentType
    quantity: Quantity
    variantId: str | None = None
    reason: str | None = None


class BulkStockAdjustment(StockAdjustment):
    productId: ExternalID


class BulkUpdateInput(BaseModel):
    adjustments: Annotated[list[object], Field(min_length=1)]


class ReserveStockInput(BaseModel):
    quantity: Quantity | None = None
    orderId: str | None = None


def _error(status: int, key: str, message: str) -> ApiError:
    return ApiError(status, f"inventory.error.{key}", message)


def _stock_info(row: Row) -> Row:
    available = row["total"] - row["reserved"]
    return {
        "productId": row["productId"],
        "total": row["total"],
        "reserved": row["reserved"],
        "available": available,
        "lowStockThreshold": row["lowStockThreshold"],
        "isLowStock": available <= row["lowStockThreshold"],
        **({"variantId": row["variantId"]} if row["variantId"] else {}),
    }


def _without_empty(row: Row, *fields: str) -> Row:
    return {key: value for key, value in row.items() if key not in fields or value}


class Inventory:
    def __init__(self, store: DataStore) -> None:
        self.store = store

    async def migrate_reservation_ownership(self) -> None:
        """Add ownership to preexisting reservation tables without assigning owners."""
        database = self.store.database
        async with self.store.transaction():
            await self.store.lock_key("inventory:reservation-ownership-schema")
            if getattr(database, "provider", None) == "sqlite":
                columns = await database.query(
                    'PRAGMA table_info("inventory_reservations")'
                )
                if any(column["name"] == "userId" for column in columns.rows):
                    return
                clause = "ADD COLUMN"
            else:
                clause = "ADD COLUMN IF NOT EXISTS"
            await database.query(
                f'ALTER TABLE "inventory_reservations" {clause} "userId" TEXT CHECK (length("userId") > 0)'
            )

    async def get(self, product_id: str, variant_id: str | None) -> Row:
        variant_id = variant_id or None
        row = await self.store.find_one(
            _STOCK, productId=product_id, variantId=variant_id
        )
        if row is None and variant_id is None:
            # The legacy read without a variant accepts any row for this product.
            row = await self.store.find_one(_STOCK, productId=product_id)
        if row is None:
            raise _error(404, "stockNotFound", "Stock record not found")
        return _stock_info(row)

    async def _movement(
        self,
        product_id: str,
        variant_id: str | None,
        kind: MovementType,
        quantity: int,
        *,
        reason: str | None = None,
        reference_id: str | None = None,
    ) -> None:
        await self.store.create(
            _MOVEMENTS,
            {
                "productId": product_id,
                "variantId": variant_id,
                "type": kind,
                "quantity": quantity,
                "reason": reason,
                "referenceId": reference_id,
            },
        )

    async def adjust(self, product_id: str, body: StockAdjustment) -> Row:
        if body.quantity < 0:
            raise _error(400, "negativeQuantity", "Quantity must be non-negative")
        variant_id, kind, count = body.variantId, body.type, body.quantity
        key = json.dumps([product_id, variant_id], ensure_ascii=False, separators=(",", ":"))
        async with self.store.transaction():
            await self.store.lock_key(f"inventory:stock:{key}")
            row = await self.store.find_one_for_update(
                _STOCK, productId=product_id, variantId=variant_id
            )
            if row is None:
                total = 0 if kind == "remove" else count
                row = await self.store.create(
                    _STOCK,
                    {"productId": product_id, "variantId": variant_id, "total": total},
                )
            else:
                total = row["total"]
                if kind == "add":
                    total += count
                elif kind == "remove":
                    total -= count
                else:
                    total = count
                if total > _MAX_STOCK:
                    raise _error(
                        400, "invalidAdjustment", "Stock exceeds the supported quantity"
                    )
                if total < row["reserved"]:
                    if kind == "set":
                        raise _error(
                            409,
                            "insufficientStockSet",
                            "Cannot set: value is below reserved quantity",
                        )
                    raise _error(
                        409,
                        "insufficientStock",
                        "Cannot remove: would drop below reserved quantity",
                    )
                updated = await self.store.update(
                    _STOCK,
                    {"total": total, "updatedAt": datetime.now(UTC)},
                    id=row["id"],
                )
                if updated is not None:
                    row = updated
            change = count if kind == "add" else -count if kind == "remove" else total
            await self._movement(
                product_id, variant_id, "adjustment", change, reason=body.reason
            )
        return _stock_info(row)

    async def reserve(
        self,
        product_id: str,
        variant_id: str | None,
        user_id: str,
        body: ReserveStockInput,
    ) -> Row:
        count, order_id = body.quantity, body.orderId
        if count is None or count < 1:
            raise _error(400, "invalidQuantity", "Quantity must be at least 1")
        if not order_id:
            raise _error(400, "orderIdRequired", "Order ID is required")
        async with self.store.transaction():
            row = await self.store.find_one_for_update(
                _STOCK, productId=product_id, variantId=variant_id
            )
            if row is None:
                raise _error(404, "stockNotFound", "Stock record not found")
            if count > row["total"] - row["reserved"]:
                raise _error(
                    409, "insufficientAvailable", "Insufficient stock available"
                )
            reservation = await self.store.create(
                _RESERVATIONS,
                {
                    "productId": product_id,
                    "variantId": variant_id,
                    "userId": user_id,
                    "quantity": count,
                    "orderId": order_id,
                },
            )
            await self.store.update(
                _STOCK,
                {"reserved": row["reserved"] + count, "updatedAt": datetime.now(UTC)},
                id=row["id"],
            )
            await self._movement(
                product_id, variant_id, "reservation", -count, reference_id=order_id
            )
        return _without_empty(reservation, "variantId", "userId")

    async def settle(
        self, reservation_id: str, session: Session, *, confirm: bool
    ) -> None:
        identifier = resource_id(reservation_id)
        if identifier is None:
            raise _error(404, "reservationNotFound", "Reservation not found")
        async with self.store.transaction():
            reservation = await self.store.find_one_for_update(
                _RESERVATIONS, id=identifier
            )
            if reservation is None:
                raise _error(404, "reservationNotFound", "Reservation not found")
            if reservation["userId"] != session.user_id and not session.has_admin_claim(
                INVENTORY_ADMIN_PERMISSION
            ):
                raise _error(
                    403,
                    "reservationForbidden",
                    "You do not have permission to modify this reservation",
                )
            product_id, variant_id, count = (
                reservation["productId"],
                reservation["variantId"],
                reservation["quantity"],
            )
            row = await self.store.find_one_for_update(
                _STOCK, productId=product_id, variantId=variant_id
            )
            if row is not None:
                remaining = max(0, row["reserved"] - count)
                adjusted = {"reserved": remaining, "updatedAt": datetime.now(UTC)}
                if confirm:
                    adjusted["total"] = max(remaining, row["total"] - count)
                await self.store.update(_STOCK, adjusted, id=row["id"])
            await self._movement(
                product_id,
                variant_id,
                "confirmation" if confirm else "release",
                -count if confirm else count,
                reference_id=identifier,
            )
            await self.store.delete(_RESERVATIONS, id=identifier)

    async def alerts(self, custom_threshold: float | None) -> list[Row]:
        rows = await self.store.find_many(
            _STOCK, order_by=(("createdAt", False), ("id", False)), limit=None
        )
        alerts = []
        for row in rows:
            available = row["total"] - row["reserved"]
            cutoff = (
                row["lowStockThreshold"]
                if custom_threshold is None
                else custom_threshold
            )
            if available <= cutoff:
                alerts.append(
                    _without_empty(
                        {
                            "productId": row["productId"],
                            "variantId": row["variantId"],
                            "available": available,
                            "threshold": row["lowStockThreshold"],
                        },
                        "variantId",
                    )
                )
        return alerts

    async def movements(self, product_id: str, page: int, limit: int) -> Row:
        rows = await self.store.find_many(
            _MOVEMENTS,
            productId=product_id,
            limit=limit,
            offset=(page - 1) * limit,
            order_by=(("createdAt", True), ("id", False)),
        )
        count = await self.store.count(_MOVEMENTS, productId=product_id)
        return {
            "data": [
                _without_empty(row, "variantId", "reason", "referenceId")
                for row in rows
            ],
            "total": count,
            "page": page,
            "limit": limit,
        }

    async def bulk_update(self, adjustments: list[object]) -> Row:
        results = []
        for raw in adjustments:
            supplied = raw if isinstance(raw, dict) else {}
            identity = {"productId": supplied.get("productId", "unknown")}
            if "variantId" in supplied:
                identity["variantId"] = supplied["variantId"]
            try:
                body = BulkStockAdjustment.model_validate(raw)
                if body.quantity < 0:
                    results.append(
                        {
                            **identity,
                            "success": False,
                            "error": "Invalid adjustment parameters",
                        }
                    )
                    continue
                stock = await self.adjust(body.productId, body)
            except ValidationError:
                results.append(
                    {
                        **identity,
                        "success": False,
                        "error": "Invalid adjustment parameters",
                    }
                )
            except ApiError as error:
                message = {
                    "inventory.error.insufficientStock": "Would drop below reserved quantity",
                    "inventory.error.insufficientStockSet": "Value is below reserved quantity",
                }.get(error.key, "Invalid adjustment parameters")
                results.append({**identity, "success": False, "error": message})
            except Exception:  # noqa: BLE001 - earlier and later adjustments must retain their individual results.
                results.append(
                    {
                        **identity,
                        "success": False,
                        "error": "Internal error processing adjustment",
                    }
                )
            else:
                results.append({**identity, "success": True, "stock": stock})
        successes = sum(item["success"] for item in results)
        return {
            "total": len(results),
            "succeeded": successes,
            "failed": len(results) - successes,
            "results": results,
        }


def _number(raw: str | None) -> float | None:
    if not raw:
        return None
    try:
        number = float(raw)
    except ValueError:
        return None
    return number if isfinite(number) else None


class InventoryRoutes:
    def __init__(self, inventory: Inventory, sessions: Sessions) -> None:
        self.inventory, self.sessions = inventory, sessions

    async def _admin(self, request: Request) -> None:
        session = await self.sessions.authenticate(request)
        if not session.has_admin_claim(INVENTORY_ADMIN_PERMISSION):
            raise _error(403, "forbidden", "Admin access required to manage inventory")

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/inventory/alerts", self.alerts, methods=["GET"])
        router.add_api_route("/inventory/bulk", self.bulk, methods=["POST"])
        router.add_api_route("/inventory/{productId}", self.get, methods=["GET"])
        router.add_api_route("/inventory/{productId}", self.adjust, methods=["PUT"])
        router.add_api_route(
            "/inventory/{productId}/reserve",
            self.reserve,
            methods=["POST"],
            status_code=201,
        )
        router.add_api_route(
            "/inventory/{productId}/movements", self.movements, methods=["GET"]
        )
        router.add_api_route(
            "/inventory/reservations/{reservationId}",
            self.release,
            methods=["DELETE"],
            status_code=204,
        )
        router.add_api_route(
            "/inventory/reservations/{reservationId}/confirm",
            self.confirm,
            methods=["POST"],
            status_code=204,
        )
        return router

    async def get(self, request: Request, productId: str) -> Response:
        await self.sessions.authenticate(request)
        return json_response(
            await self.inventory.get(productId, request.query_params.get("variantId"))
        )

    async def adjust(self, request: Request, productId: str) -> Response:
        await self._admin(request)
        body = await parse_resource_input(
            request,
            StockAdjustment,
            validation_key="inventory.error.invalidAdjustment",
            message="Invalid adjustment: quantity and valid type (add, remove, set) are required",
        )
        return json_response(await self.inventory.adjust(productId, body))

    async def reserve(self, request: Request, productId: str) -> Response:
        session = await self.sessions.authenticate(request)
        body = await parse_resource_input(
            request,
            ReserveStockInput,
            validation_key="inventory.error.invalidQuantity",
            message="Quantity must be at least 1",
        )
        result = await self.inventory.reserve(
            productId, request.query_params.get("variantId"), session.user_id, body
        )
        return json_response(result, 201)

    async def release(self, request: Request, reservationId: str) -> Response:
        session = await self.sessions.authenticate(request)
        await self.inventory.settle(reservationId, session, confirm=False)
        return Response(status_code=204)

    async def confirm(self, request: Request, reservationId: str) -> Response:
        session = await self.sessions.authenticate(request)
        await self.inventory.settle(reservationId, session, confirm=True)
        return Response(status_code=204)

    async def alerts(self, request: Request) -> Response:
        await self.sessions.authenticate(request)
        return json_response(
            await self.inventory.alerts(_number(request.query_params.get("threshold")))
        )

    async def movements(self, request: Request, productId: str) -> Response:
        await self.sessions.authenticate(request)
        page = min(
            _MAX_STOCK, max(1, int(_number(request.query_params.get("page")) or 1))
        )
        limit = min(100, max(1, int(_number(request.query_params.get("limit")) or 20)))
        return json_response(await self.inventory.movements(productId, page, limit))

    async def bulk(self, request: Request) -> Response:
        await self._admin(request)
        body = await parse_resource_input(
            request,
            BulkUpdateInput,
            validation_key="inventory.error.adjustmentsRequired",
            message="At least one adjustment is required",
        )
        return json_response(await self.inventory.bulk_update(body.adjustments))
