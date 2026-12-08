"""User-owned invoices and recorded payments with decimal totals."""

import json
from datetime import UTC, date, datetime
from decimal import ROUND_HALF_UP, Decimal
from math import isfinite
from typing import Annotated, Literal, TypedDict

from fastapi import APIRouter, Request, Response
from pydantic import (
    BaseModel,
    BeforeValidator,
    Field,
    StringConstraints,
    field_validator,
)

from molecule_api.config import parse_config_number
from molecule_api.database import DataStore, Row
from molecule_api.http import ApiError, json_response, parse_resource_input
from molecule_api.session import Sessions, resource_id

type InvoiceStatus = Literal["draft", "sent", "partial", "paid", "overdue", "void"]
INVOICE_STATUSES = ("draft", "sent", "partial", "paid", "overdue", "void")
_INVOICES = "invoices"
_CENT = Decimal("0.01")
_ZERO = Decimal("0.00")
_MAX = Decimal("9999999999.99")


def _decimal(value: object) -> Decimal:
    if type(value) not in {int, float, Decimal}:
        raise ValueError("An invoice amount must be a number")
    amount = Decimal(str(value))
    if not amount.is_finite() or abs(amount) > _MAX:
        raise ValueError("Invoice amount is out of range")
    return amount


TaxRate = Annotated[Decimal, BeforeValidator(_decimal), Field(ge=0, le=100)]
Positive = Annotated[Decimal, BeforeValidator(_decimal), Field(gt=0)]
Money = Annotated[Decimal, BeforeValidator(_decimal), Field(ge=0)]
Currency = Annotated[str, StringConstraints(min_length=3, max_length=8)]
Text = Annotated[str, StringConstraints(min_length=1)]
ClientID = Annotated[str, StringConstraints(min_length=1, max_length=255)]


class LineItem(BaseModel):
    description: Text
    quantity: Positive
    unit_price: Money


class InvoicePatch(BaseModel):
    due_date: str | None = None
    notes: str | None = None
    tax_rate: TaxRate | None = None
    currency: Currency | None = None

    @field_validator("*", mode="before")
    @classmethod
    def no_explicit_null(cls, value: object) -> object:
        if value is None:
            raise ValueError(
                "An explicitly supplied invoice field must contain a value"
            )
        return value


class InvoiceCreateInput(InvoicePatch):
    client_id: ClientID
    items: Annotated[list[LineItem], Field(min_length=1)]


class InvoiceUpdateInput(InvoicePatch):
    items: list[LineItem] | None = None
    status: InvoiceStatus | None = None


class RecordPaymentInput(BaseModel):
    amount: Positive


class InvoiceTotals(TypedDict):
    subtotal: Decimal
    tax_amount: Decimal
    total: Decimal


def _round(value: Decimal) -> Decimal:
    return value.quantize(_CENT, rounding=ROUND_HALF_UP)


def compute_totals(items: list[LineItem], tax_rate: Decimal) -> InvoiceTotals:
    subtotal = _round(sum((line.quantity * line.unit_price for line in items), _ZERO))
    tax_amount = _round(subtotal * tax_rate / 100)
    return {
        "subtotal": subtotal,
        "tax_amount": tax_amount,
        "total": subtotal + tax_amount,
    }


def _items(raw: object) -> list[Row]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return []
    return (
        [item for item in raw if isinstance(item, dict)]
        if isinstance(raw, list)
        else []
    )


def _wire_items(items: list[LineItem]) -> list[Row]:
    return [
        {
            "description": line.description,
            "quantity": float(line.quantity),
            "unit_price": float(line.unit_price),
        }
        for line in items
    ]


def _iso_stamp(raw: datetime | date | str | None) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, str):
        return raw or None
    if isinstance(raw, date) and not isinstance(raw, datetime):
        return raw.isoformat()
    return raw.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def to_invoice(row: Row) -> Row:
    result = dict(row)
    result["items"] = _items(row["items"])
    for key in ("subtotal", "tax_rate", "tax_amount", "total", "amount_paid"):
        result[key] = float(row[key])
    result["issue_date"] = (_iso_stamp(row["issue_date"]) or "")[:10]
    due = _iso_stamp(row["due_date"])
    result["due_date"] = due[:10] if due else None
    for key in ("created_at", "updated_at", "paid_at"):
        result[key] = _iso_stamp(row[key])
    return result


class Invoices:
    def __init__(self, store: DataStore) -> None:
        self.store = store
        self._sqlite = getattr(store.database, "provider", None) == "sqlite"

    def _stored(self, amount: Decimal) -> Decimal | str:
        if amount > _MAX:
            raise ApiError(
                400,
                "invoice.invalidAmount",
                "Invoice amount exceeds the supported range",
            )
        return str(amount) if self._sqlite else amount

    def _stored_totals(self, totals: InvoiceTotals) -> Row:
        return {
            "subtotal": self._stored(totals["subtotal"]),
            "tax_amount": self._stored(totals["tax_amount"]),
            "total": self._stored(totals["total"]),
        }

    def _date(self, raw: date | str | None) -> date | str | None:
        if raw is None:
            return None
        try:
            day = date.fromisoformat(raw[:10]) if isinstance(raw, str) else raw
        except ValueError:
            raise ApiError(
                400, "invoice.invalidDueDate", "Invoice due date is invalid"
            ) from None
        return day.isoformat() if self._sqlite else day

    async def _next_number(self, user_id: str, year: int) -> str:
        ordinal = 1 + await self.store.count(_INVOICES, user_id=user_id)
        while True:
            number = f"INV-{year}-{ordinal:04d}"
            if (
                await self.store.find_one(_INVOICES, user_id=user_id, number=number)
                is None
            ):
                return number
            ordinal += 1

    async def _row(
        self, invoice_id: str, user_id: str, *, lock: bool = False
    ) -> Row | None:
        identifier = resource_id(invoice_id)
        if identifier is None:
            return None
        finder = self.store.find_one_for_update if lock else self.store.find_one
        return await finder(_INVOICES, id=identifier, user_id=user_id)

    async def list_for_user(
        self,
        user_id: str,
        *,
        client_id: str | None,
        status: str | None,
        page: int,
        limit: int,
    ) -> Row:
        filters: Row = {"user_id": user_id}
        if client_id:
            filters["client_id"] = client_id
        if status:
            filters["status"] = status
        rows = await self.store.find_many(
            _INVOICES,
            limit=limit,
            offset=(page - 1) * limit,
            order_by=(("issue_date", True), ("created_at", True), ("id", False)),
            **filters,
        )
        return {
            "data": [to_invoice(row) for row in rows],
            "total": await self.store.count(_INVOICES, **filters),
            "page": page,
            "limit": limit,
        }

    async def get_for_user(self, invoice_id: str, user_id: str) -> Row | None:
        row = await self._row(invoice_id, user_id)
        return to_invoice(row) if row is not None else None

    async def create_for_user(self, user_id: str, body: InvoiceCreateInput) -> Row:
        tax_rate = body.tax_rate or _ZERO
        totals = compute_totals(body.items, tax_rate)
        now = datetime.now(UTC)
        async with self.store.transaction():
            await self.store.lock_key(f"invoice:number:{user_id}")
            number = await self._next_number(user_id, now.year)
            row = await self.store.create(
                _INVOICES,
                {
                    "user_id": user_id,
                    "client_id": body.client_id,
                    "number": number,
                    "status": "draft",
                    "items": _wire_items(body.items),
                    **self._stored_totals(totals),
                    "tax_rate": self._stored(_round(tax_rate)),
                    "currency": body.currency or "USD",
                    "notes": body.notes,
                    "issue_date": self._date(now.date()),
                    "due_date": self._date(body.due_date),
                    "created_at": now,
                    "updated_at": now,
                },
            )
        return to_invoice(row)

    async def update_for_user(
        self, invoice_id: str, user_id: str, body: InvoiceUpdateInput
    ) -> Row | None:
        async with self.store.transaction():
            row = await self._row(invoice_id, user_id, lock=True)
            if row is None:
                return None
            fields = body.model_dump(
                exclude_unset=True, exclude={"items", "tax_rate", "due_date"}
            )
            if "due_date" in body.model_fields_set:
                fields["due_date"] = self._date(body.due_date)
            if body.items is not None:
                fields["items"] = _wire_items(body.items)
            current_total = Decimal(str(row["total"]))
            if body.items is not None or body.tax_rate is not None:
                tax_rate = (
                    body.tax_rate
                    if body.tax_rate is not None
                    else Decimal(str(row["tax_rate"]))
                )
                items = (
                    body.items
                    if body.items is not None
                    else [
                        LineItem.model_validate(item) for item in _items(row["items"])
                    ]
                )
                totals = compute_totals(items, tax_rate)
                fields.update(self._stored_totals(totals))
                fields["tax_rate"] = self._stored(_round(tax_rate))
                current_total = totals["total"]
            now = datetime.now(UTC)
            if body.status == "paid" and row["status"] != "paid":
                fields.update(paid_at=now, amount_paid=self._stored(current_total))
            fields["updated_at"] = now
            updated = await self.store.update(
                _INVOICES, fields, id=row["id"], user_id=user_id
            )
            return to_invoice(updated) if updated else None

    async def delete_for_user(self, invoice_id: str, user_id: str) -> bool:
        identifier = resource_id(invoice_id)
        return bool(
            identifier
            and await self.store.delete(_INVOICES, id=identifier, user_id=user_id)
        )

    async def record_payment(
        self, invoice_id: str, user_id: str, amount: Decimal
    ) -> Row | None:
        if not amount.is_finite() or amount <= _ZERO:
            raise ApiError(
                400, "invoice.invalidAmount", "Invoice payment must be positive"
            )
        async with self.store.transaction():
            row = await self._row(invoice_id, user_id, lock=True)
            if row is None:
                return None
            paid = _round(Decimal(str(row["amount_paid"])) + amount)
            full = paid >= Decimal(str(row["total"]))
            now = datetime.now(UTC)
            updates = {
                "amount_paid": self._stored(paid),
                "status": "paid" if full else "partial",
                "updated_at": now,
                **({"paid_at": now} if full else {}),
            }
            current = await self.store.update(
                _INVOICES, updates, id=row["id"], user_id=user_id
            )
            return to_invoice(current) if current else None


def _positive_page(value: str | None, default: int) -> int:
    parsed = parse_config_number(value or "")
    return (
        max(1, min(2**31 - 1, int(parsed))) if parsed and isfinite(parsed) else default
    )


def _response(invoice: Row | None) -> Response:
    return (
        json_response(invoice)
        if invoice is not None
        else json_response({"error": "Invoice not found"}, 404)
    )


class InvoiceRoutes:
    def __init__(self, invoices: Invoices, sessions: Sessions) -> None:
        self.invoices, self.sessions = invoices, sessions

    def router(self) -> APIRouter:
        router = APIRouter()
        router.add_api_route("/invoices", self.list, methods=["GET"])
        router.add_api_route("/invoices/{id}", self.get, methods=["GET"])
        router.add_api_route(
            "/invoices", self.create, methods=["POST"], status_code=201
        )
        router.add_api_route("/invoices/{id}", self.update, methods=["PUT"])
        router.add_api_route(
            "/invoices/{id}", self.delete, methods=["DELETE"], status_code=204
        )
        router.add_api_route("/invoices/{id}/payment", self.payment, methods=["POST"])
        return router

    async def list(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        query = request.query_params
        result = await self.invoices.list_for_user(
            session.user_id,
            client_id=query.get("client_id"),
            status=query.get("status"),
            page=_positive_page(query.get("page"), 1),
            limit=_positive_page(query.get("limit"), 50),
        )
        return json_response(result)

    async def get(self, request: Request, id: str) -> Response:
        session = await self.sessions.authenticate(request)
        return _response(await self.invoices.get_for_user(id, session.user_id))

    async def create(self, request: Request) -> Response:
        session = await self.sessions.authenticate(request)
        body = await parse_resource_input(
            request,
            InvoiceCreateInput,
            validation_key="validation.error.invalidInput",
            message="Invalid invoice",
        )
        return json_response(
            await self.invoices.create_for_user(session.user_id, body), 201
        )

    async def update(self, request: Request, id: str) -> Response:
        session = await self.sessions.authenticate(request)
        body = await parse_resource_input(
            request,
            InvoiceUpdateInput,
            validation_key="validation.error.invalidInput",
            message="Invalid invoice",
        )
        return _response(await self.invoices.update_for_user(id, session.user_id, body))

    async def delete(self, request: Request, id: str) -> Response:
        session = await self.sessions.authenticate(request)
        deleted = await self.invoices.delete_for_user(id, session.user_id)
        return Response(status_code=204) if deleted else _response(None)

    async def payment(self, request: Request, id: str) -> Response:
        session = await self.sessions.authenticate(request)
        body = await parse_resource_input(
            request,
            RecordPaymentInput,
            validation_key="validation.error.invalidInput",
            message="Invalid invoice payment",
        )
        return _response(
            await self.invoices.record_payment(id, session.user_id, body.amount)
        )
