"""Carts, exact monetary estimates, coupon scopes, and concurrent writes."""

import asyncio
import os
import secrets
from decimal import Decimal
from pathlib import Path

from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.database import DataStore
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.carts import AddCartItemInput, Carts
from molecule_api.server import CART, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_parallel_item_adds_share_one_cart_and_one_line_per_variant(
    resource_database,
    run_original_resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [CART])
    carts = bonds.require("cart", as_type=Carts)
    async with app.router.lifespan_context(app):
        variants = [None, "blue", None, "blue", "yellow", None]
        snapshots = await asyncio.gather(
            *(
                carts.add(
                    "external-account",
                    AddCartItemInput(
                        productId="fixture",
                        name="Fixture",
                        price=2.01,
                        quantity=1,
                        variantId=variant,
                    ),
                )
                for variant in variants
            )
        )
        assert len({snapshot["id"] for snapshot in snapshots}) == 1
        cart = await carts.get("external-account")
        assert {item.get("variantId"): item["quantity"] for item in cart["items"]} == {
            None: 3,
            "blue": 2,
            "yellow": 1,
        }
        assert cart["total"] == 12.06
        assert (
            await DataStore(resource_database).count("carts", userId="external-account")
            == 1
        )

    if os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR"):
        reference = await run_original_resource_database(
            "cart",
            """
            try {
              const snapshots = await Promise.all(data.variants.map(async variantId => {
                const response = {locals:{session:{userId:'external-account'}},
                  status(value) { this.statusCode = value; return this; },
                  json(body) { this.body = body; return this; }};
                await provider.requestHandlerMap.addItem({body:{variantId,
                  productId:'fixture',name:'Fixture',price:2.01,quantity:1}},response);
                return [response.statusCode,response.body.id];
              }));
              const response = {locals:{session:{userId:'external-account'}},
                status(value) { this.statusCode = value; return this; },
                json(body) { this.body = body; return this; }};
              await provider.requestHandlerMap.getCart({},response);
              process.stdout.write(JSON.stringify({
                statuses:snapshots.map(entry => entry[0]),
                cartCount:(await pool.query('SELECT id FROM carts')).rowCount,
                allSame:snapshots.every(entry => entry[1] === response.body.id),
                total:response.body.total,
                quantities:Object.fromEntries(response.body.items.map(item =>
                  [item.variantId ?? 'default',item.quantity])),
              }));
            } finally { await pool.end(); }
            """,
            "carts.sql",
            {"variants": variants},
        )
        assert reference == {
            "statuses": [201] * 6,
            "cartCount": 1,
            "allSame": True,
            "total": 12.06,
            "quantities": {"default": 3, "blue": 2, "yellow": 1},
        }


def test_cart_routes_coupon_totals_cross_account_exclusion_and_rate_limit(
    resource_database,
):
    bonds = _bonds(resource_database)
    bonds.bond("rate-limit", MemoryRateLimit(RateLimitOptions(maximum=3)))
    app = create_app(bonds, [USER, CART])
    with TestClient(app) as client:
        store = DataStore(resource_database)
        for code, type_, value, active in (
            ("SAVE25", "percentage", 25, True),
            ("FREE", "fixed", 999, True),
            ("INACTIVE", "fixed", 1, False),
        ):
            amount = (
                Decimal(value)
                if getattr(resource_database, "provider", None) == "postgresql"
                else value
            )
            client.portal.call(
                store.create,
                "coupons",
                {"code": code, "type": type_, "value": amount, "active": active},
            )

        tokens = []
        for name in ("cart-shopper", "cart-viewer"):
            created = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert created.status_code == 201
            tokens.append(created.json()["accessToken"])
        client.cookies.clear()
        shopper, viewer = ({"Authorization": f"Bearer {token}"} for token in tokens)
        path = "/api/cart"
        assert client.get(path).json()["errorKey"] == "resource.error.unauthorized"
        assert client.get(path + "/summary", headers=shopper).json() == {
            "itemCount": 0,
            "uniqueItems": 0,
            "subtotal": 0,
            "total": 0,
        }
        cart = client.get(path, headers=shopper).json()
        assert cart["items"] == [] and "coupon" not in cart
        client.get(path, headers=viewer)

        payload = {
            "productId": "camera",
            "name": "Camera",
            "price": 12.95,
            "quantity": 2,
            "metadata": {"gift": True},
        }
        invalid_money = client.post(
            path + "/items", headers=shopper, json={**payload, "price": "1"}
        )
        assert (
            invalid_money.status_code == 400
            and invalid_money.json()["errorKey"] == "cart.error.invalidPrice"
        )
        invalid_quantity = client.post(
            path + "/items", headers=shopper, json={**payload, "quantity": 1.5}
        )
        assert (
            invalid_quantity.status_code == 400
            and invalid_quantity.json()["errorKey"] == "cart.error.invalidQuantity"
        )
        added = client.post(path + "/items", headers=shopper, json=payload)
        assert added.status_code == 201 and added.json()["subtotal"] == 25.9
        item = added.json()["items"][0]
        assert item["metadata"] == {"gift": True}
        client.post(
            path + "/items",
            headers=shopper,
            json={**payload, "variantId": "blue", "price": 9.10, "quantity": 1},
        )
        item_path = path + "/items/" + item["id"]
        assert (
            client.put(item_path, headers=viewer, json={"quantity": 3}).status_code
            == 404
        )
        assert client.delete(item_path, headers=viewer).status_code == 404
        updated = client.put(item_path, headers=shopper, json={"quantity": 3}).json()
        assert updated["subtotal"] == 47.95

        coupon_path = path + "/coupon"
        inactive = client.post(coupon_path, headers=shopper, json={"code": "INACTIVE"})
        assert (
            inactive.status_code == 404
            and inactive.headers["ratelimit-remaining"] == "2"
        )
        discounted = client.post(coupon_path, headers=shopper, json={"code": "SAVE25"})
        assert (
            discounted.status_code == 200
            and discounted.headers["ratelimit-remaining"] == "1"
        )
        assert (
            discounted.json()["discount"] == 11.99
            and discounted.json()["total"] == 35.96
        )
        free = client.post(coupon_path, headers=shopper, json={"code": "FREE"})
        assert free.json()["total"] == 0 and free.json()["discount"] == 47.95
        limited = client.post(coupon_path, headers=shopper, json={"code": "SAVE25"})
        assert limited.status_code == 429 and int(limited.headers["retry-after"]) > 0
        assert (
            client.post(
                coupon_path, headers=viewer, json={"code": "SAVE25"}
            ).status_code
            == 200
        )
        without_coupon = client.delete(coupon_path, headers=shopper).json()
        assert "coupon" not in without_coupon and without_coupon["total"] == 47.95
        assert client.delete(item_path, headers=shopper).json()["subtotal"] == 9.1
        assert client.delete(path, headers=shopper).status_code == 204
        cleared = client.get(path, headers=shopper).json()
        assert (
            cleared["id"] == cart["id"]
            and not cleared["items"]
            and "coupon" not in cleared
        )


async def test_mounted_cart_matches_original_express(
    resource_database, run_original_resource_database
):
    item = {
        "productId": "fixture",
        "name": "Fixture",
        "price": 10.075,
        "quantity": 2,
        "metadata": {"gift": True},
        "variantId": "blue",
    }
    coupons = [
        ("SAVE25", "percentage", 25, True),
        ("FREE", "fixed", 999, True),
        ("INACTIVE", "fixed", 1, False),
    ]
    cases = [
        ("GET", "", "none", None),
        ("GET", "/summary", "owner", None),
        ("GET", "", "owner", None),
        ("GET", "", "observer", None),
        ("POST", "/items", "owner", {**item, "price": "1"}),
        ("POST", "/items", "owner", {**item, "quantity": 1.5}),
        ("POST", "/items", "owner", item),
        (
            "POST",
            "/items",
            "owner",
            {**item, "variantId": None, "price": 9.10, "quantity": 1},
        ),
        ("PUT", "/items/:item", "observer", {"quantity": 3}),
        ("DELETE", "/items/:item", "observer", None),
        ("PUT", "/items/no-id", "owner", {"quantity": 3}),
        ("PUT", "/items/:item", "owner", {"quantity": 3}),
        ("POST", "/coupon", "owner", {"code": "INACTIVE"}),
        ("POST", "/coupon", "owner", {"code": "SAVE25"}),
        ("POST", "/coupon", "owner", {"code": "FREE"}),
        ("POST", "/coupon", "owner", {"code": "SAVE25"}),
        ("POST", "/coupon", "observer", {"code": "SAVE25"}),
        ("GET", "/summary", "owner", None),
        ("DELETE", "/coupon", "owner", None),
        ("DELETE", "/items/:item", "owner", None),
        ("DELETE", "", "owner", None),
        ("GET", "", "owner", None),
    ]
    coupon_schema = (
        Path(__file__).resolve().parents[1]
        / "src/molecule_api/schemas/cart_coupons.sql"
    ).read_text()
    reference = await run_original_resource_database(
        "cart",
        """
        const {default: express} = await import('express');
        const {bond} = await import('@molecule/api-bond');
        const counts = new Map();
        bond('rate-limit',{async consume(key) {
          const count=(counts.get(key) ?? 0)+1;
          counts.set(key,count);
          return {allowed:count<=3,total:3,remaining:Math.max(3-count,0),
            resetAt:new Date(Date.now()+60000),retryAfter:60};
        }});
        await pool.query(data.postgresUrl ? data.couponSchema : backend.translateDdlToSqlite(data.couponSchema));
        for (const line of data.coupons) {
          await pool.query('INSERT INTO coupons (code,type,value,active) VALUES ($1,$2,$3,$4)',line);
        }
        const people = {owner:'11111111-2222-4555-8222-111111111111',
          observer:'22222222-3333-4555-8222-222222222222'};
        const app = express();
        app.use(express.json());
        app.use((req,res,next) => {
          const userId=people[req.get('x-persona')];
          if (userId) res.locals.session={userId};
          next();
        });
        for (const route of provider.routes) {
          app[route.method]('/api'+route.path,
            ...(route.middlewares ?? []).map(name=>provider.requestHandlerMap[name]),
            provider.requestHandlerMap[route.handler]);
        }
        const listener=app.listen(0,'127.0.0.1');
        await new Promise(resolve=>listener.once('listening',resolve));
        const origin='http://127.0.0.1:'+listener.address().port+'/api/cart';
        const result=[];
        let itemId='';
        try {
          for (const [method,path,persona,input] of data.cases) {
            const res=await fetch(origin+path.replace(':item',itemId),{method,
              headers:{'x-persona':persona,'content-type':'application/json'},
              ...(input!==null?{body:JSON.stringify(input)}:{})});
            const body=res.status===204?null:await res.json();
            if (res.status===201 && !itemId) itemId=body.items[0].id;
            result.push([res.status,body,res.headers.get('ratelimit-remaining')]);
          }
        } finally {
          await new Promise(resolve=>listener.close(resolve));
          await pool.end();
        }
        process.stdout.write(JSON.stringify(result));
        """,
        "carts.sql",
        {"cases": cases, "coupons": coupons, "couponSchema": coupon_schema},
    )
    bonds = _bonds(resource_database)
    bonds.bond("rate-limit", MemoryRateLimit(RateLimitOptions(maximum=3)))
    app = create_app(bonds, [USER, CART])
    actual = []
    async with (
        app.router.lifespan_context(app),
        AsyncClient(
            transport=ASGITransport(app=app), base_url="http://fixture.test"
        ) as client,
    ):
        for code, type_, value, active in coupons:
            await DataStore(resource_database).create(
                "coupons",
                {
                    "code": code,
                    "type": type_,
                    "value": Decimal(value)
                    if resource_database.provider == "postgresql"
                    else value,
                    "active": active,
                },
            )
        sessions = {"none": {}}
        for actor in ("owner", "observer"):
            signup = await client.post(
                "/api/users",
                json={"username": f"cart-{actor}", "password": "valid-password"},
            )
            assert signup.status_code == 201
            sessions[actor] = {"authorization": signup.headers["authorization"]}
        client.cookies.clear()
        item_id = ""
        for method, path, persona, body in cases:
            response = await client.request(
                method,
                "/api/cart" + path.replace(":item", item_id),
                headers=sessions[persona],
                json=body,
            )
            document = None if response.status_code == 204 else response.json()
            if response.status_code == 201 and not item_id:
                item_id = document["items"][0]["id"]
            actual.append(
                [
                    response.status_code,
                    document,
                    response.headers.get("ratelimit-remaining"),
                ]
            )

    def comparable(record):
        status, body, remaining = record
        if isinstance(body, dict) and "items" in body:
            body = {
                key: field
                for key, field in body.items()
                if key not in {"id", "userId", "updatedAt"}
            }
            body["items"] = [
                {key: field for key, field in entry.items() if key != "id"}
                for entry in body["items"]
            ]
        return [status, body, remaining]

    for case, observed, expected in zip(cases, actual, reference, strict=True):
        assert comparable(observed) == comparable(expected), case[:3]
