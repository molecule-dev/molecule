"""Invoice rounding, owner-scoped reads, numbering, and payment recording."""

import asyncio
import json
import os
import secrets
import shutil
from decimal import Decimal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.resources.invoices import InvoiceCreateInput, Invoices, LineItem
from molecule_api.server import INVOICE, USER, create_app


_INVOICE_ROUTER = """
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import express from 'express';
import { setPool, setStore } from '@molecule/api-database';
import { createInvoiceRouter } from './dist/index.js';
const fixture = JSON.parse(readFileSync(0, 'utf8'));
let pool, store;
if (fixture.sqlite) {
  const sqlite = await import('@molecule/api-database-sqlite');
  pool = sqlite.createPool({ path: fixture.sqlite });
  store = sqlite.createStore(pool);
} else {
  const postgres = await import('@molecule/api-database-postgresql');
  pool = postgres.pool;
  store = postgres.store;
}
setPool(pool);
setStore(store);
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  const userId = req.headers['x-invoice-fixture-user'];
  if (userId) res.locals.session = { userId };
  next();
});
app.use('/invoices', createInvoiceRouter());
app.use((error, _req, res, _next) => {
  const tagged = typeof error?.statusCode === 'number' && typeof error?.errorKey === 'string';
  res.status(tagged ? error.statusCode : 500).json(
    tagged ? { error: error.message, errorKey: error.errorKey } : { error: 'Invoice fixture failed' },
  );
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port + '/invoices';
try {
  const rows = await Promise.all(fixture.requests.map(async request => {
    const response = await fetch(origin + request.path, {
      method: request.method,
      headers: {'content-type':'application/json', 'x-invoice-fixture-user':request.user},
      body: request.body ? JSON.stringify(request.body) : undefined,
    });
    return [response.status, response.status === 204 ? null : await response.json()];
  }));
  process.stdout.write(JSON.stringify(rows));
} finally {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await pool.end();
}
"""


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_invoice_routes_share_transactional_database_with_typescript(
    resource_database, tmp_path,
):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_INVOICE_JS_DIR")
    if not node or not fixture:
        pytest.skip("The compiled TypeScript invoice fixture is required")
    environment = {"PATH": os.environ.get("PATH", os.defpath), "TZ": "UTC"}
    connection = {}
    if resource_database.provider == "sqlite":
        path = tmp_path / "invoices.sqlite"
        database = SQLitePool(str(path))
        connection["sqlite"] = str(path)
    else:
        database = resource_database
        parsed = urlsplit(database._dsn)
        options = dict(parse_qsl(parsed.query))
        options["options"] = f"-c search_path={options.pop('search_path')}"
        environment["DATABASE_URL"] = urlunsplit(parsed._replace(query=urlencode(options)))

    async def original(*requests):
        process = await asyncio.create_subprocess_exec(
            node, "--input-type=module", "--eval", _INVOICE_ROUTER,
            cwd=fixture, env=environment, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        payload = json.dumps({**connection, "requests": requests}).encode()
        output, _ = await asyncio.wait_for(process.communicate(payload), 25)
        assert process.returncode == 0, "The original invoice router did not complete"
        return json.loads(output)

    app = create_app(_bonds(database), [USER, INVOICE])
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://invoice.test") as client,
    ):
        accounts = [
            await client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            for username in ("wire-invoice-owner", "wire-invoice-reader")
        ]
        assert all(account.status_code == 201 for account in accounts)
        owner, other = (account.json()["props"]["id"] for account in accounts)
        client.cookies.clear()
        auth = {"Authorization": f"Bearer {accounts[0].json()['accessToken']}"}
        fields = {
            "client_id": "invoice-reference",
            "items": [{"description": "Fractional item", "quantity": 0.5, "unit_price": 2.01}],
            "tax_rate": 50,
            "due_date": "2027-01-05",
        }
        create = {"path": "", "method": "POST", "user": owner, "body": fields}
        rows, native = await asyncio.gather(
            original(create, create, create),
            client.post("/api/invoices", headers=auth, json=fields),
        )
        assert [row[0] for row in rows] == [201, 201, 201]
        assert native.status_code == 201
        invoices = [row[1] for row in rows] + [native.json()]
        assert {invoice["number"].rsplit("-", 1)[-1] for invoice in invoices} == {
            "0001", "0002", "0003", "0004",
        }
        for invoice in invoices:
            assert (invoice["subtotal"], invoice["tax_amount"], invoice["total"]) == (1.01, 0.51, 1.52)
        path = "/" + invoices[0]["id"]
        private, listed = await original(
            {"path": path, "user": other},
            {"path": "?client_id=invoice-reference&limit=4", "user": owner},
        )
        assert private == [404, {"error": "Invoice not found"}]
        assert listed[0] == 200 and listed[1]["total"] == 4
        pay = {"path": path + "/payment", "method": "POST", "user": owner, "body": {"amount": 0.38}}
        remote, *local = await asyncio.gather(
            original(pay, pay),
            *(client.post("/api/invoices" + path + "/payment", headers=auth, json=pay["body"]) for _ in range(2)),
        )
        assert [payment[0] for payment in remote] == [200, 200]
        assert all(payment.status_code == 200 for payment in local)
        outcomes = [entry[1]["amount_paid"] for entry in remote] + [entry.json()["amount_paid"] for entry in local]
        assert sorted(outcomes) == [0.38, 0.76, 1.14, 1.52]
        settled = (await client.get("/api/invoices" + path, headers=auth)).json()
        assert settled["status"] == "paid" and settled["paid_at"]

        second = "/" + invoices[1]["id"]
        updated, invalid = await original(
            {"path": second, "method": "PUT", "user": owner, "body": {"tax_rate": 0, "status": "paid"}},
            {**create, "body": {**fields, "due_date": "2027-02-30"}},
        )
        assert updated[0] == 200 and updated[1]["total"] == updated[1]["amount_paid"] == 1.01
        assert invalid[0] == 400 and invalid[1]["errorKey"] == "invoice.invalidDueDate"
        removed, = await original({"path": path, "method": "DELETE", "user": owner})
        assert removed == [204, None]
        assert (await client.get("/api/invoices" + path, headers=auth)).status_code == 404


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
