"""Product catalog and variants on both database bonds."""

import asyncio
import secrets

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.custom_permissions import CustomPermissions
from molecule_api.resources.products import CreateProductInput, Products
from molecule_api.server import PRODUCT, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_concurrent_product_slugs_fit_historic_schema(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [PRODUCT])
    products = bonds.require("product", as_type=Products)
    async with app.router.lifespan_context(app):
        name = "X" * 255
        writes = await asyncio.gather(
            *(
                products.create(CreateProductInput(name=name, price=25))
                for _ in range(5)
            )
        )
    slugs = {record["slug"] for record in writes}
    assert slugs == {"x" * 255, *("x" * 253 + f"-{number}" for number in range(2, 6))}


def test_product_routes_signed_admin_and_permissions_public_reads_and_soft_delete(
    resource_database,
):
    bonds = _bonds(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    permissions = CustomPermissions()
    bonds.bond("permissions", permissions)
    app = create_app(bonds, [USER, PRODUCT])
    with TestClient(app) as client:
        minted = []
        for name in ("catalog-merchant", "catalog-reader"):
            response = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert response.status_code == 201
            minted.append(response.json()["accessToken"])
        client.cookies.clear()
        merchant_token, reader_token = minted
        merchant = {"Authorization": f"Bearer {merchant_token}"}
        reader = {"Authorization": f"Bearer {reader_token}"}
        path = "/api/products"
        assert client.get(path).json() == {"data": [], "page": 1, "perPage": 20}
        assert client.post(path, json={}).status_code == 401
        assert (
            client.post(
                path,
                headers=reader,
                json={"name": "Fake admin", "price": 1, "isAdmin": True},
            ).status_code
            == 403
        )

        account = tokens.verify(merchant_token)["userId"]
        client.portal.call(
            permissions.create_role,
            {
                "name": "merchant",
                "permissions": [{"action": "manage", "resource": "product"}],
            },
        )
        client.portal.call(permissions.assign, f"user:{account}", "merchant")
        assert (
            client.post(path, headers=merchant, json={"price": 0}).json()["errorKey"]
            == "product.error.nameRequired"
        )
        assert (
            client.post(
                path, headers=merchant, json={"name": "Catalog sample", "price": -1}
            ).json()["errorKey"]
            == "product.error.invalidPrice"
        )
        assert (
            client.post(path, headers=merchant, json={"name": "🎧", "price": 0}).json()[
                "errorKey"
            ]
            == "product.error.invalidName"
        )

        created = client.post(
            path,
            headers=merchant,
            json={"name": " Café Mug ", "price": 1299, "sku": "MUG-1", "inventory": 4},
        )
        assert created.status_code == 201
        product = created.json()
        assert (
            product["name"],
            product["slug"],
            product["status"],
            product["currency"],
            product["price"],
        ) == (
            "Café Mug",
            "cafe-mug",
            "draft",
            "USD",
            1299,
        )
        item = f"{path}/{product['id']}"
        assert client.get(item).json() == product
        assert client.get(
            path, params={"status": "draft", "page": 1, "perPage": 1}
        ).json()["data"] == [product]
        assert client.get(path, params={"status": "active"}).json()["data"] == []
        assert client.patch(item, headers=reader, json={"price": 1}).status_code == 403
        assert (
            client.post(
                f"{item}/variants", headers=reader, json={"name": "Small"}
            ).status_code
            == 403
        )
        assert client.delete(item, headers=reader).status_code == 403

        claims = tokens.verify(reader_token)
        claimed_token = tokens.sign({**claims, "permissions": ["product:manage"]}, 300)
        admin = {"Authorization": f"Bearer {claimed_token}"}
        updated = client.patch(
            item,
            headers=admin,
            json={"name": "Renamed Mug", "inventory": None, "status": "active"},
        )
        assert updated.status_code == 200
        assert (
            updated.json()["slug"] == "cafe-mug" and updated.json()["inventory"] is None
        )
        variant = client.post(
            f"{item}/variants", headers=admin, json={"name": " Blue ", "sku": "MUG-1-B"}
        )
        assert variant.status_code == 201
        assert variant.json()["name"] == "Blue" and variant.json()["price"] is None
        assert client.get(f"{item}/variants").json() == [variant.json()]
        assert client.delete(item, headers=admin).status_code == 204
        assert (
            client.get(item).status_code
            == client.get(f"{item}/variants").status_code
            == 404
        )
        assert (
            client.post(
                f"{item}/variants", headers=admin, json={"name": "Archived"}
            ).status_code
            == 404
        )
        assert client.get(path, params={"status": "active"}).json()["data"] == []
        assert client.delete(item, headers=admin).status_code == 404


async def test_product_routes_match_original_express(compare_mounted_resource):
    product = {"name": " Café Mug ", "price": 1299, "sku": "MUG-1", "inventory": 4}
    variant = {"name": " Blue ", "sku": "MUG-1-B", "price": 2**53 - 1}
    await compare_mounted_resource(
        "product",
        None,
        "products.sql",
        PRODUCT,
        [
            ["GET", "", "none", None],
            ["POST", "", "none", product],
            ["POST", "", "observer", {**product, "isAdmin": True}],
            ["POST", "", "moderator", {"price": 0}],
            ["POST", "", "moderator", {**product, "price": -1}],
            ["POST", "", "moderator", {"name": "🎧", "price": 0}],
            ["POST", "", "moderator", product],
            ["GET", "/:id", "none", None],
            ["GET", "?status=draft&perPage=1", "none", None],
            ["GET", "?status=active", "none", None],
            ["PATCH", "/:id", "observer", {"price": 1}],
            ["POST", "/:id/variants", "observer", variant],
            ["DELETE", "/:id", "observer", None],
            [
                "PATCH",
                "/:id",
                "moderator",
                {"name": "Renamed Mug", "inventory": None, "status": "active"},
            ],
            ["POST", "/:id/variants", "moderator", variant, "variant"],
            ["GET", "/:id/variants", "none", None],
            ["DELETE", "/:id", "moderator", None],
            ["GET", "/:id", "none", None],
            ["GET", "/:id/variants", "none", None],
            ["POST", "/:id/variants", "moderator", variant, "missing"],
            ["GET", "?status=active", "none", None],
            ["DELETE", "/:id", "moderator", None],
        ],
        same_database_engine=True,
        administration_permission="product:manage",
    )
