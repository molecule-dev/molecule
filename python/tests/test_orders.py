"""Order catalog pricing, merchant lifecycle authorization, and durable ordering."""

import asyncio
import secrets
from importlib.resources import files
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.http import ApiError
from molecule_api.resources.orders import (
    CreateOrderInput,
    CreateOrderItemInput,
    Orders,
    set_order_merchant_authorizer,
)
from molecule_api.server import ORDER, PRODUCT, USER, create_app


async def test_original_order_routes(compare_mounted_resource):
    first = "aaaaaaaa-2222-4555-8222-111111111111"
    second = "bbbbbbbb-3333-4555-8222-222222222222"
    variant = "cccccccc-4444-4555-8222-333333333333"
    order = {
        "items": [
            {
                "productId": first,
                "variantId": variant,
                "name": "Large",
                "price": 1,
                "quantity": 2,
            },
            {
                "productId": second,
                "variantId": variant,
                "name": "Second",
                "price": 1,
                "quantity": 1,
            },
        ],
        "shippingAddress": {"city": "Tallinn", "country": "EE"},
        "billingAddress": {"city": "Tartu", "country": "EE"},
        "discount": 20,
        "tax": 14.99,
        "shipping": 2,
        "notes": "Fixture order",
    }
    await compare_mounted_resource(
        "order",
        None,
        ("orders.sql", "products.sql"),
        ORDER,
        [
            ["POST", "", "none", order],
            [
                "POST",
                "",
                "owner",
                {
                    "items": [
                        {
                            "name": "Missing",
                            "productId": "dddddddd-5555-4555-8222-444444444444",
                            "price": 1,
                            "quantity": 1,
                        }
                    ]
                },
            ],
            ["POST", "", "owner", order, "order"],
            ["GET", "/:order", "owner", None],
            ["GET", "/:order", "observer", None],
            ["GET", "?status=pending&limit=1", "owner", None],
            ["PUT", "/:order/status", "moderator", {"status": "confirmed"}],
            ["PUT", "/:order/status", "owner", {"status": "confirmed"}],
            ["PUT", "/:order/status", "moderator", {"status": "shipped"}],
            *[
                [
                    "PUT",
                    "/:order/status",
                    "moderator",
                    {"status": stage, "metadata": {"stage": stage}},
                ]
                for stage in ("confirmed", "processing", "shipped", "delivered")
            ],
            ["POST", "/:order/refund", "owner", {"amount": 10}],
            ["POST", "/:order/refund", "moderator", {"amount": 9000}],
            [
                "POST",
                "/:order/refund",
                "moderator",
                {"amount": 14.5, "reason": "Fixture credit"},
            ],
            ["GET", "/:order/history", "owner", None],
            ["GET", "/:order/history", "moderator", None],
            ["POST", "", "owner", order, "cancelled"],
            ["POST", "/:cancelled/cancel", "observer", None],
            ["POST", "/:cancelled/cancel", "owner", {"reason": "Fixture cancellation"}],
            ["GET", "/:cancelled/history", "owner", None],
        ],
        generated_timestamps=("refundedAt",),
        same_database_engine=True,
        additional_features=(PRODUCT,),
        fixture_rows=(
            (
                "products",
                {"id": first, "name": "First product", "slug": "first", "price": 1599},
            ),
            (
                "products",
                {
                    "id": second,
                    "name": "Second product",
                    "slug": "second",
                    "price": 599,
                },
            ),
            (
                "product_variants",
                {"id": variant, "productId": first, "name": "Large", "price": 1299},
            ),
        ),
        order_merchant_after=7,
    )


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_legacy_order_items_receive_position_and_keep_standalone_estimates(
    resource_database,
):
    schema = files("molecule_api").joinpath("schemas/orders.sql").read_text()
    legacy = schema.replace('"image" TEXT,', '"image" TEXT').replace(
        '  "position" INTEGER NOT NULL DEFAULT 0 CHECK ("position" >= 0)\n',
        "",
    )
    await resource_database.open()
    try:
        await resource_database.migrate([legacy])
        bonds = _bonds(resource_database)
        app = create_app(bonds, [ORDER])
        async with app.router.lifespan_context(app):
            orders = bonds.require("order", as_type=Orders)
            buyer = str(uuid4())
            order = await orders.create(
                buyer,
                CreateOrderInput(
                    items=[
                        CreateOrderItemInput(
                            productId="standalone-b",
                            name="Second name",
                            price=14.50,
                            quantity=2,
                        ),
                        CreateOrderItemInput(
                            productId="standalone-a",
                            name="First name",
                            price=10.30,
                            quantity=1,
                        ),
                    ]
                ),
            )
            assert order["subtotal"] == 39.30
            assert [item["productId"] for item in order["items"]] == [
                "standalone-b",
                "standalone-a",
            ]
            read_back = await orders.read(str(order["id"]), buyer)
            assert [item["productId"] for item in read_back["items"]] == [
                "standalone-b",
                "standalone-a",
            ]
    finally:
        await resource_database.close()


async def test_competing_merchant_transitions_create_one_event(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [ORDER])
    merchant = str(uuid4())
    set_order_merchant_authorizer(
        bonds, lambda row, user_id, request: user_id == merchant
    )
    async with app.router.lifespan_context(app):
        orders = bonds.require("order", as_type=Orders)
        buyer = str(uuid4())
        order = await orders.create(
            buyer,
            CreateOrderInput(
                items=[
                    CreateOrderItemInput(
                        productId="item", name="Line", price=12, quantity=1
                    ),
                ]
            ),
        )
        order_id = str(order["id"])
        results = await asyncio.gather(
            *(
                orders.transition(order_id, merchant, "confirmed", None)
                for _ in range(2)
            ),
            return_exceptions=True,
        )
        assert [result["status"] for result in results if isinstance(result, dict)] == [
            "confirmed"
        ]
        assert [
            result.status for result in results if isinstance(result, ApiError)
        ] == [409]
        assert [event["status"] for event in await orders.history(order_id, buyer)] == [
            "pending",
            "confirmed",
        ]


async def test_original_competing_order_transitions_append_one_event(
    run_original_resource_database,
):
    result = await run_original_resource_database(
        "order",
        r"""
        try {
          const owner = '11111111-2222-4555-8222-111111111111';
          const merchant = '22222222-3333-4555-8222-222222222222';
          const createResponse = {
            locals:{session:{userId:owner}}, status(code) { this.code=code; return this; },
            json(body) { this.body=body; return this; },
          };
          await provider.create({body:{items:[{productId:'standalone',name:'Line',price:1.005,quantity:2}]}},createResponse);
          let entered = 0;
          let release;
          const bothReady = new Promise(resolve => { release = resolve; });
          provider.setOrderMerchantAuthorizer(async () => {
            if (++entered === 2) release();
            await bothReady;
            return true;
          });
          const transition = async () => {
            const response = {
              code:200, locals:{session:{userId:merchant}}, status(code) { this.code=code; return this; },
              json(body) { this.body=body; return this; },
            };
            await provider.updateStatus({params:{id:createResponse.body.id},body:{status:'confirmed'}},response);
            return response.code;
          };
          const statuses = (await Promise.all([transition(),transition()])).sort();
          const history = await database.findMany('order_events', {
            orderBy:[{field:'createdAt',direction:'asc'}],
          });
          console.log(JSON.stringify({statuses, history:history.map(row => row.status),
            createStatus:createResponse.code, subtotal:createResponse.body.subtotal}));
        } finally { await pool.end(); }
        """,
        "orders.sql",
        {},
    )
    assert result == {
        "statuses": [200, 409],
        "history": ["pending", "confirmed"],
        "createStatus": 201,
        "subtotal": 2.02,
    }


def test_order_routes_use_catalog_amounts_and_require_merchant_approval(
    resource_database,
):
    bonds = _bonds(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    app = create_app(bonds, [USER, PRODUCT, ORDER])
    with TestClient(app) as client:
        accounts = []
        for name in ("order-buyer", "order-merchant", "order-viewer"):
            response = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert response.status_code == 201
            accounts.append(response.json()["accessToken"])
        client.cookies.clear()
        buyer, merchant, viewer = (
            {"Authorization": f"Bearer {token}"} for token in accounts
        )
        merchant_claims = tokens.verify(accounts[1])
        catalog_admin = {
            "Authorization": f"Bearer {tokens.sign({**merchant_claims, 'permissions': ['product:manage']}, 300)}"
        }
        first = client.post(
            "/api/products",
            headers=catalog_admin,
            json={"name": "First product", "price": 1599},
        ).json()
        next_ = client.post(
            "/api/products",
            headers=catalog_admin,
            json={"name": "Second product", "price": 599},
        ).json()
        variant = client.post(
            f"/api/products/{first['id']}/variants",
            headers=catalog_admin,
            json={"name": "Large", "price": 1299},
        ).json()
        order_path = "/api/orders"
        payload = {
            "items": [
                {
                    "productId": first["id"],
                    "variantId": variant["id"],
                    "name": "Large",
                    "price": 1,
                    "quantity": 2,
                },
                {
                    "productId": next_["id"],
                    "variantId": variant["id"],
                    "name": "Second",
                    "price": 1,
                    "quantity": 1,
                },
            ],
            "discount": 20,
            "tax": 14.99,
            "shipping": 2,
            "notes": "Fixture order",
            "shippingAddress": {"city": "Tallinn", "country": "EE"},
        }
        assert client.post(order_path, json=payload).status_code == 401
        missing = client.post(
            order_path,
            headers=buyer,
            json={
                "items": [
                    {
                        "productId": str(uuid4()),
                        "name": "Missing",
                        "price": 1,
                        "quantity": 1,
                    }
                ]
            },
        )
        assert (
            missing.status_code == 400
            and missing.json()["errorKey"] == "order.error.unknownProduct"
        )
        response = client.post(order_path, headers=buyer, json=payload)
        assert response.status_code == 201
        order = response.json()
        assert [line["price"] for line in order["items"]] == [1299, 599]
        assert (order["subtotal"], order["total"], order["status"]) == (
            3197,
            3193.99,
            "pending",
        )
        assert order["shippingAddress"] == {"city": "Tallinn", "country": "EE"}
        item_path = order_path + "/" + order["id"]
        assert client.get(item_path, headers=viewer).status_code == 403
        assert client.get(item_path + "/history", headers=merchant).status_code == 403
        assert (
            client.put(
                item_path + "/status", headers=merchant, json={"status": "confirmed"}
            ).status_code
            == 403
        )

        async def authorize(row, user_id, request):
            return user_id == merchant_claims["userId"] and request.method in {
                "PUT",
                "POST",
            }

        set_order_merchant_authorizer(bonds, authorize)
        assert (
            client.put(
                item_path + "/status", headers=buyer, json={"status": "confirmed"}
            ).status_code
            == 403
        )
        for state in ("confirmed", "processing", "shipped", "delivered"):
            updated = client.put(
                item_path + "/status",
                headers=merchant,
                json={"status": state, "metadata": {"stage": state}},
            )
            assert updated.status_code == 200 and updated.json()["status"] == state
        assert client.post(item_path + "/refund", headers=buyer).status_code == 403
        too_large = client.post(
            item_path + "/refund", headers=merchant, json={"amount": 9999}
        )
        assert (
            too_large.status_code == 400
            and too_large.json()["errorKey"] == "order.error.invalidRefundAmount"
        )
        refund = client.post(
            item_path + "/refund",
            headers=merchant,
            json={"amount": 10.25, "reason": "Fixture adjustment"},
        )
        assert (
            refund.status_code == 200
            and refund.json()["amount"] == 10.25
            and refund.json()["status"] == "refunded"
        )
        assert client.post(item_path + "/refund", headers=merchant).status_code == 409
        events = client.get(item_path + "/history", headers=buyer).json()
        assert [event["status"] for event in events] == [
            "pending",
            "confirmed",
            "processing",
            "shipped",
            "delivered",
            "refunded",
        ]
        assert events[-1]["metadata"] == {
            "amount": 10.25,
            "reason": "Fixture adjustment",
        }
        result = client.get(
            order_path, headers=buyer, params={"status": "refunded", "limit": 1}
        ).json()
        assert result["total"] == 1 and result["data"][0]["items"] == order["items"]

        pending = client.post(order_path, headers=buyer, json=payload).json()
        cancel = f"{order_path}/{pending['id']}/cancel"
        assert client.post(cancel, headers=viewer).status_code == 403
        assert client.post(cancel, headers=buyer).json()["status"] == "cancelled"
