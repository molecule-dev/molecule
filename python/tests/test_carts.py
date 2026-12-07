"""Carts, exact monetary estimates, coupon scopes, and concurrent writes."""

import asyncio
import secrets
from decimal import Decimal

from fastapi.testclient import TestClient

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
        assert client.get(path).json()["errorKey"] == "cart.error.unauthorized"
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
