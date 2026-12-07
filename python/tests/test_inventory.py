"""Inventory authorization, consistent stock writes, and legacy rows."""

import asyncio
import secrets
from importlib.resources import files

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.http import ApiError
from molecule_api.resources.inventory import (
    Inventory,
    ReserveStockInput,
    StockAdjustment,
)
from molecule_api.server import INVENTORY, USER, create_app
from molecule_api.session import Session


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_parallel_stock_reservations_and_settlement_do_not_oversell(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [INVENTORY])
    inventory = bonds.require("inventory", as_type=Inventory)
    async with app.router.lifespan_context(app):
        await inventory.adjust(
            "fixture-product", StockAdjustment(type="set", quantity=7)
        )
        results = await asyncio.gather(
            *(
                inventory.reserve(
                    "fixture-product",
                    None,
                    f"account-{n}",
                    ReserveStockInput(quantity=2, orderId=f"order-{n}"),
                )
                for n in range(8)
            ),
            return_exceptions=True,
        )
        successes = [result for result in results if isinstance(result, dict)]
        failures = [result for result in results if isinstance(result, ApiError)]
        assert len(successes) == 3 and len(failures) == 5
        assert all(failure.status == 409 for failure in failures)
        stock = await inventory.get("fixture-product", None)
        assert (stock["total"], stock["reserved"], stock["available"]) == (7, 6, 1)

        reservation = successes[0]
        owner = Session(reservation["userId"], "device", None)
        attempts = await asyncio.gather(
            *(
                inventory.settle(str(reservation["id"]), owner, confirm=True)
                for _ in range(2)
            ),
            return_exceptions=True,
        )
        assert sum(value is None for value in attempts) == 1
        assert [value.status for value in attempts if isinstance(value, ApiError)] == [
            404
        ]
        stock = await inventory.get("fixture-product", None)
        assert (stock["total"], stock["reserved"], stock["available"]) == (5, 4, 1)
        changes = await inventory.movements("fixture-product", 1, 20)
        assert changes["total"] == 5
        assert sum(change["type"] == "confirmation" for change in changes["data"]) == 1


async def test_legacy_ownerless_reservations_are_admin_only(resource_database):
    script = files("molecule_api").joinpath("schemas/inventory.sql").read_text()
    legacy = "\n".join(
        line for line in script.splitlines() if not line.strip().startswith('"userId"')
    )
    await resource_database.open()
    try:
        await resource_database.migrate([legacy])
        prior = await resource_database.query(
            """
INSERT INTO "inventory_reservations" ("productId", "orderId", "quantity")
VALUES ($1, $2, $3) RETURNING "id"
""",
            ("historic-product", "old-order", 3),
        )
        bonds = _bonds(resource_database)
        app = create_app(bonds, [INVENTORY])
        async with app.router.lifespan_context(app):
            service = bonds.require("inventory", as_type=Inventory)
            id_ = str(prior.rows[0]["id"])
            with pytest.raises(ApiError) as denied:
                await service.settle(
                    id_, Session("reader", "device", None), confirm=False
                )
            assert denied.value.key == "inventory.error.reservationForbidden"
            await service.settle(
                id_, Session("admin", "device", None, {"role": "admin"}), confirm=False
            )
            assert (await service.movements("historic-product", 1, 10))["data"][0][
                "type"
            ] == "release"
    finally:
        await resource_database.close()


def test_inventory_routes_claims_stock_filters_adjustments_and_reservation_access(
    resource_database,
):
    bonds = _bonds(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    app = create_app(bonds, [USER, INVENTORY])
    with TestClient(app) as client:
        access = []
        for username in ("inventory-staff", "inventory-buyer"):
            registered = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert registered.status_code == 201
            access.append(registered.json()["accessToken"])
        client.cookies.clear()
        staff_claims, buyer_claims = (tokens.verify(value) for value in access)
        admin = {
            "Authorization": f"Bearer {tokens.sign({**staff_claims, 'permissions': ['inventory:manage']}, 300)}"
        }
        staff = {"Authorization": f"Bearer {access[0]}"}
        buyer = {"Authorization": f"Bearer {access[1]}"}

        path = "/api/inventory/speaker"
        assert client.get(path).status_code == 401
        assert client.get(path, headers=buyer).status_code == 404
        assert (
            client.put(
                path, headers=staff, json={"type": "set", "quantity": 99}
            ).status_code
            == 403
        )
        assert (
            client.put(
                path, headers=admin, json={"type": "set", "quantity": -1}
            ).json()["errorKey"]
            == "inventory.error.negativeQuantity"
        )
        stock = client.put(
            path, headers=admin, json={"type": "set", "quantity": 12}
        ).json()
        assert stock == {
            "productId": "speaker",
            "available": 12,
            "total": 12,
            "reserved": 0,
            "lowStockThreshold": 10,
            "isLowStock": False,
        }
        variant = client.put(
            path,
            headers=admin,
            json={"type": "set", "quantity": 5, "variantId": "black"},
        ).json()
        assert (
            client.get(path, headers=buyer, params={"variantId": "black"}).json()
            == variant
        )
        assert client.get("/api/inventory/alerts", headers=buyer).json() == [
            {
                "productId": "speaker",
                "variantId": "black",
                "available": 5,
                "threshold": 10,
            },
        ]

        reserved = client.post(
            path + "/reserve?variantId=black",
            headers=buyer,
            json={"quantity": 3, "orderId": "fixture-order"},
        )
        assert reserved.status_code == 201
        body = reserved.json()
        assert body["userId"] == buyer_claims["userId"] and body["variantId"] == "black"
        reservation = f"/api/inventory/reservations/{body['id']}"
        assert client.delete(reservation, headers=staff).status_code == 403
        bulk = client.post(
            "/api/inventory/bulk",
            headers=admin,
            json={
                "adjustments": [
                    {
                        "productId": "speaker",
                        "variantId": "black",
                        "type": "set",
                        "quantity": 2,
                    },
                    {
                        "productId": "speaker",
                        "type": "add",
                        "quantity": 1,
                        "reason": "received",
                    },
                    {"type": "bad", "quantity": 2},
                ]
            },
        ).json()
        assert (bulk["total"], bulk["succeeded"], bulk["failed"]) == (3, 1, 2)
        assert bulk["results"][0]["error"] == "Value is below reserved quantity"
        assert bulk["results"][1]["stock"]["total"] == 13
        assert client.post(reservation + "/confirm", headers=buyer).status_code == 204
        assert (
            client.get(path, headers=buyer, params={"variantId": "black"}).json()[
                "total"
            ]
            == 2
        )
        assert client.delete(reservation, headers=admin).status_code == 404
        history = client.get(
            path + "/movements", headers=buyer, params={"page": 1, "limit": 2}
        ).json()
        assert (
            history["total"],
            history["page"],
            history["limit"],
            len(history["data"]),
        ) == (5, 1, 2, 2)
