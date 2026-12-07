"""Invoice rounding, owner-scoped reads, numbering, and payment recording."""

import asyncio
import secrets
from decimal import Decimal
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.invoices import InvoiceCreateInput, Invoices, LineItem
from molecule_api.server import INVOICE, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_concurrent_invoice_numbers_and_partial_payments(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [INVOICE])
    invoices = bonds.require("invoice", as_type=Invoices)
    user = str(uuid4())
    input_ = InvoiceCreateInput(
        client_id="fixture-client",
        items=[
            LineItem(description="Line", quantity=Decimal(3), unit_price=Decimal(15))
        ],
    )
    async with app.router.lifespan_context(app):
        created = await asyncio.gather(
            *(invoices.create_for_user(user, input_) for _ in range(4))
        )
        assert {invoice["number"].rsplit("-", 1)[-1] for invoice in created} == {
            "0001",
            "0002",
            "0003",
            "0004",
        }
        invoice_id = str(created[0]["id"])
        payments = await asyncio.gather(
            *(
                invoices.record_payment(invoice_id, user, Decimal("11.25"))
                for _ in range(4)
            )
        )
        assert {entry["amount_paid"] for entry in payments} == {11.25, 22.5, 33.75, 45}
        settled = await invoices.get_for_user(invoice_id, user)
        assert (
            settled["status"] == "paid"
            and settled["paid_at"]
            and settled["amount_paid"] == 45
        )


def test_invoice_routes_numeric_totals_owner_filters_and_partial_to_paid(
    resource_database,
):
    app = create_app(_bonds(resource_database), [USER, INVOICE])
    with TestClient(app) as client:
        access_tokens = []
        for username in ("invoice-owner", "invoice-other"):
            response = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert response.status_code == 201
            access_tokens.append(response.json()["accessToken"])
        client.cookies.clear()
        owner, reader = (
            {"Authorization": f"Bearer {token}"} for token in access_tokens
        )
        path = "/api/invoices"
        assert client.get(path).status_code == 401
        created = client.post(
            path,
            headers=owner,
            json={
                "client_id": "fixture-client",
                "items": [
                    {"description": "Main line", "quantity": 3, "unit_price": 19.99},
                    {"description": "Half hour", "quantity": 0.5, "unit_price": 2.5},
                ],
                "tax_rate": 20,
                "currency": "EUR",
                "due_date": "2027-01-05",
                "notes": "Test reference",
            },
        )
        assert created.status_code == 201
        invoice = created.json()
        assert (
            invoice["subtotal"],
            invoice["tax_amount"],
            invoice["total"],
            invoice["status"],
        ) == (61.22, 12.24, 73.46, "draft")
        assert invoice["due_date"] == "2027-01-05" and invoice["currency"] == "EUR"
        assert len(invoice["issue_date"]) == 10 and invoice["paid_at"] is None
        item = path + "/" + invoice["id"]
        assert client.get(item, headers=reader).json() == {"error": "Invoice not found"}
        assert (
            client.put(item, headers=reader, json={"status": "void"}).status_code == 404
        )
        assert (
            client.post(
                item + "/payment", headers=reader, json={"amount": 1}
            ).status_code
            == 404
        )
        assert client.delete(item, headers=reader).status_code == 404
        assert client.get(path, headers=reader).json()["total"] == 0

        updated = client.put(
            item, headers=owner, json={"tax_rate": 10, "status": "sent"}
        ).json()
        assert (updated["tax_amount"], updated["total"], updated["status"]) == (
            6.12,
            67.34,
            "sent",
        )
        assert (
            client.post(
                item + "/payment", headers=owner, json={"amount": -0.5}
            ).status_code
            == 400
        )
        partial = client.post(
            item + "/payment", headers=owner, json={"amount": 10.12}
        ).json()
        assert (partial["amount_paid"], partial["status"], partial["paid_at"]) == (
            10.12,
            "partial",
            None,
        )
        paid = client.post(
            item + "/payment", headers=owner, json={"amount": 57.22}
        ).json()
        assert (
            paid["amount_paid"] == 67.34
            and paid["status"] == "paid"
            and paid["paid_at"]
        )
        result = client.get(
            path,
            headers=owner,
            params={
                "client_id": "fixture-client",
                "status": "paid",
                "page": 1,
                "limit": 1,
            },
        ).json()
        assert result == {"data": [paid], "page": 1, "limit": 1, "total": 1}
        assert client.delete(item, headers=owner).status_code == 204
        assert client.get(item, headers=owner).status_code == 404
