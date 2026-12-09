"""Inventory authorization, consistent stock writes, and legacy rows."""

import asyncio
import secrets
from importlib.resources import files
from pathlib import Path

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


async def test_inventory_routes_match_original_express(compare_mounted_resource):
    path = "/inventory/speaker"
    variant = path + "?variantId=black"
    reserve = path + "/reserve?variantId=black"
    first = "/inventory/reservations/:reservation"
    second = "/inventory/reservations/:released"
    standard = {"type": "set", "quantity": 12}
    black = {"type": "set", "quantity": 5, "variantId": "black"}
    await compare_mounted_resource(
        "inventory",
        None,
        "inventory.sql",
        INVENTORY,
        [
            ["GET", path, "none", None],
            ["GET", path, "owner", None],
            ["PUT", path, "owner", standard],
            ["PUT", path, "moderator", {**standard, "quantity": -1}],
            ["PUT", path, "moderator", standard],
            ["GET", path + "/movements?page=1&limit=2", "owner", None],
            ["PUT", path, "moderator", black],
            ["GET", variant, "owner", None],
            ["GET", "/inventory/alerts", "owner", None],
            ["POST", reserve, "owner", {"quantity": 0, "orderId": "first-order"}],
            [
                "POST",
                reserve,
                "owner",
                {"quantity": 2, "orderId": "first-order"},
                "reservation",
            ],
            ["DELETE", first, "observer", None],
            ["POST", reserve, "owner", {"quantity": 4, "orderId": "next-order"}],
            ["PUT", path, "moderator", {**black, "quantity": 1}],
            ["POST", first + "/confirm", "owner", None],
            ["POST", first + "/confirm", "owner", None],
            [
                "POST",
                reserve,
                "observer",
                {"quantity": 1, "orderId": "next-order"},
                "released",
            ],
            ["DELETE", second, "moderator", None],
            ["GET", variant, "observer", None],
            [
                "POST",
                "/inventory/bulk",
                "moderator",
                {
                    "adjustments": [
                        {"productId": "speaker", "type": "add", "quantity": 2}
                    ]
                },
            ],
            ["GET", path, "observer", None],
        ],
        same_database_engine=True,
        path_prefix="",
        administration_permission="inventory:manage",
    )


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


async def test_original_concurrent_inventory_matches_python_reservations(
    run_original_resource_database,
):
    result = await run_original_resource_database(
        "inventory",
        """
        async function request(handler, params, body, session) {
          let status = 200;
          let data = null;
          const response = {
            locals:{session}, status(code) { status = code; return this; },
            json(value) { data = value; return this; }, end() {}
          };
          await provider.requestHandlerMap[handler]({params, body, query:{}}, response);
          return {status, data};
        }
        const product = {productId:'fixture-product'};
        const administrator = {userId:'fixture-staff',isAdmin:true};
        const stockOwner = {userId:'fixture-customer'};
        await request('updateStock',product,{type:'set',quantity:7},administrator);
        const reserved = await Promise.all(Array.from({length:8}, (_, index) =>
          request('reserve',product,{orderId:'order-'+index,quantity:2},stockOwner)));
        const first = reserved.find(result => result.status === 201);
        const params = {reservationId:first.data.id};
        const settled = await Promise.all([
          request('confirm',params,null,stockOwner), request('confirm',params,null,stockOwner)
        ]);
        const stock = await request('getStock',product,null,stockOwner);
        const movements = await request('getMovements',product,null,stockOwner);
        await pool.end();
        process.stdout.write(JSON.stringify({
          reservations:reserved.map(entry=>entry.status),
          confirmations:settled.map(entry=>entry.status),stock:stock.data,
          movements:movements.data.data.map(entry=>entry.type),
        }));
        """,
        "inventory.sql",
        {},
    )
    assert sorted(result["reservations"]) == [201] * 3 + [409] * 5
    assert sorted(result["confirmations"]) == [204, 404]
    assert {
        key: result["stock"][key] for key in ("total", "reserved", "available")
    } == {
        "total": 5,
        "reserved": 4,
        "available": 1,
    }
    assert sorted(result["movements"]) == [
        "adjustment",
        "confirmation",
        "reservation",
        "reservation",
        "reservation",
    ]


async def test_legacy_ownerless_reservations_are_admin_only(resource_database):
    script = files("molecule_api").joinpath("schemas/inventory.sql").read_text()
    legacy = "\n".join(
        line
        for line in script.splitlines()
        if not line.strip().startswith(
            ('"userId"', 'ALTER TABLE "inventory_reservations"')
        )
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


async def test_original_setup_migrates_existing_ownerless_reservations(
    run_original_resource_database,
):
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/inventory/src/__setup__/inventory.sql"
    )
    result = await run_original_resource_database(
        "inventory",
        """
        await pool.query('ALTER TABLE "inventory_reservations" DROP COLUMN "userId"');
        const legacy = await pool.query(
          'INSERT INTO "inventory_reservations" ("productId", "orderId", "quantity") ' +
          'VALUES ($1, $2, $3) RETURNING "id"', ['fixture-product', 'old-order', 2]
        );
        const migration = data.source.split(';')
          .map(line => line.replace(/^\\s*--.*$/gm, '').trim())
          .find(line => line.startsWith('ALTER TABLE "inventory_reservations"'));
        await pool.query(data.postgresUrl ? migration : backend.translateDdlToSqlite(migration));
        const reservationId = legacy.rows[0].id;
        async function release(session) {
          let status;
          const response = {
            locals:{session}, status(code) { status = code; return this; },
            json() {}, end() {}
          };
          await provider.requestHandlerMap.release({params:{reservationId}},response);
          return status;
        }
        const row = await database.findById('inventory_reservations',reservationId);
        const denied = await release({userId:'fixture-customer'});
        const accepted = await release({userId:'fixture-staff',isAdmin:true});
        await pool.end();
        process.stdout.write(JSON.stringify({owner:row.userId,denied,accepted}));
        """,
        "inventory.sql",
        {"source": source.read_text()},
    )
    assert result == {"owner": None, "denied": 403, "accepted": 204}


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
