"""Property visibility, nested resource writes, and room-type administration."""

import asyncio
import secrets
from importlib.resources import files

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.database import DataStore
from molecule_api.http import ApiError
from molecule_api.resources.properties import (
    Properties,
    PropertyAmenityInput,
    PropertyPatch,
    PropertyUnitInput,
)
from molecule_api.server import PROPERTY, ROOM_TYPE, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def _account(client, username):
    response = client.post(
        "/api/users", json={"username": username, "password": "valid-password"}
    )
    assert response.status_code == 201
    client.cookies.clear()
    return response.json()["accessToken"]


async def test_property_migration_and_concurrent_nested_writes(resource_database):
    schema = files("molecule_api.schemas").joinpath("properties.sql").read_text()
    legacy_properties = schema.split("-- Tenant-scoping", 1)[0].replace(
        '  "ownerId" TEXT,\n', ""
    )
    store = DataStore(resource_database)
    await resource_database.open()
    try:
        await resource_database.migrate([legacy_properties])
        legacy = await store.create(
            "properties",
            {
                "name": "Legacy draft",
                "slug": "legacy-draft",
                "addressLine1": "1 Test",
                "city": "Tallinn",
                "countryCode": "EE",
            },
        )
        bonds = _bonds(resource_database)
        app = create_app(bonds, [PROPERTY])
        async with app.router.lifespan_context(app):
            properties = bonds.require("property", as_type=Properties)
            assert (await store.find_one("properties", id=legacy["id"]))[
                "ownerId"
            ] is None
            owner = "external-subject"
            for viewer in (None, owner):
                with pytest.raises(ApiError) as unavailable:
                    await properties.read(legacy["id"], viewer)
                assert unavailable.value.status == 404
            body = PropertyPatch(
                name="A" * 255, addressLine1="1 Test", city="Tallinn", countryCode="ee"
            )
            first, second = await asyncio.gather(
                *(properties.create(owner, body) for _ in range(2))
            )
            assert (
                first["slug"] != second["slug"]
                and max(len(first["slug"]), len(second["slug"])) == 255
            )
            units = await asyncio.gather(
                *(
                    properties.create_child(
                        first["id"],
                        owner,
                        "units",
                        PropertyUnitInput(name=f"Unit {index}"),
                    )
                    for index in range(5)
                )
            )
            assert len({unit["id"] for unit in units}) == 5
            assert (await properties.read(first["id"], owner))["unitCount"] == 5
            amenities = await asyncio.gather(
                *(
                    properties.create_child(
                        first["id"],
                        owner,
                        "amenities",
                        PropertyAmenityInput(code="WiFi", label="Wi-Fi"),
                    )
                    for _ in range(2)
                ),
                return_exceptions=True,
            )
            assert sum(isinstance(result, dict) for result in amenities) == 1
            assert (
                sum(
                    isinstance(result, ApiError) and result.status == 409
                    for result in amenities
                )
                == 1
            )
    finally:
        await resource_database.close()


def test_property_routes_drafts_publish_and_soft_delete(resource_database):
    app = create_app(_bonds(resource_database), [USER, PROPERTY])
    with TestClient(app) as client:
        owner, other = (
            {"Authorization": "Bearer " + _account(client, name)}
            for name in ("property-owner", "property-other")
        )
        path = "/api/properties"
        payload = {
            "name": "  Harbor View  ",
            "addressLine1": "1 Test",
            "city": "Tallinn",
            "countryCode": "ee",
            "type": "hotel",
            "latitude": 59.437,
        }
        assert client.post(path, json=payload).status_code == 401
        response = client.post(path, headers=owner, json=payload)
        assert response.status_code == 201
        property_ = response.json()
        assert (
            property_["name"],
            property_["slug"],
            property_["status"],
            property_["countryCode"],
        ) == ("Harbor View", "harbor-view", "draft", "EE")
        detail = path + "/" + property_["id"]
        assert client.get(detail).status_code == 404
        assert client.get(detail, headers=other).status_code == 404
        assert client.get(path + "?status=draft", headers=other).json()["data"] == []
        assert client.get(path + "?status=draft", headers=owner).json()["data"] == [
            property_
        ]
        assert (
            client.patch(detail, headers=other, json={"status": "active"}).status_code
            == 403
        )
        unit = {"name": "  Deck Room  ", "floor": 0, "isAvailable": False}
        assert client.get(detail + "/units").status_code == 404
        assert (
            client.post(detail + "/units", headers=other, json=unit).status_code == 403
        )
        response = client.post(detail + "/units", headers=owner, json=unit)
        assert response.status_code == 201 and response.json()["isAvailable"] is False
        assert response.json()["name"] == "Deck Room"
        for position in (2, 1):
            photo = {
                "url": f"https://example.org/photo-{position}",
                "position": position,
            }
            assert (
                client.post(detail + "/photos", headers=owner, json=photo).status_code
                == 201
            )
        amenity = {"code": "  Pool  ", "label": "Outdoor pool"}
        assert (
            client.post(detail + "/amenities", headers=owner, json=amenity).json()[
                "code"
            ]
            == "pool"
        )
        assert (
            client.post(detail + "/amenities", headers=owner, json=amenity).status_code
            == 409
        )
        assert (
            client.patch(detail, headers=owner, json={"status": "active"}).json()[
                "unitCount"
            ]
            == 1
        )
        listing = client.get(
            path + "?status=draft&type=hotel&city=Tallinn&perPage=1"
        ).json()
        assert listing["data"][0]["id"] == property_["id"] and listing["perPage"] == 1
        assert [
            photo["position"] for photo in client.get(detail + "/photos").json()
        ] == [1, 2]
        assert len(client.get(detail + "/amenities").json()) == 1
        assert client.delete(detail, headers=other).status_code == 403
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(detail + "/photos", headers=owner).status_code == 404


def test_room_type_routes_signed_admin_updates_and_public_filters(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, ROOM_TYPE])
    with TestClient(app) as client:
        token = _account(client, "room-manager")
        jwt = bonds.require("jwt", as_type=JwtSessionTokens)
        reader = {"Authorization": "Bearer " + token}
        manager = {
            "Authorization": "Bearer "
            + jwt.sign({**jwt.verify(token), "permissions": ["roomType:manage"]}, 300)
        }
        path = "/api/room-types"
        body = {
            "propertyId": "external-property",
            "name": "Spa suite",
            "capacity": 4,
            "baseRateCents": 12000,
            "currency": "EUR",
            "totalUnits": 2,
            "amenities": ["spa"],
            "metadata": {"accessible": True},
        }
        assert client.post(path, json=body).status_code == 401
        assert client.post(path, headers=reader, json=body).status_code == 403
        assert (
            client.post(path, headers=manager, json={**body, "capacity": 0}).json()[
                "errorKey"
            ]
            == "roomType.error.invalidCapacity"
        )
        response = client.post(path, headers=manager, json=body)
        assert response.status_code == 201
        room = response.json()
        assert (
            room["active"] is True
            and room["amenities"] == ["spa"]
            and room["photos"] == []
        )
        detail = path + "/" + room["id"]
        assert client.get(detail).json() == room
        assert (
            client.patch(detail, headers=reader, json={"baseRateCents": 1}).status_code
            == 403
        )
        filters = {
            "propertyId": "external-property",
            "minCapacity": 4,
            "activeOnly": "true",
            "limit": 1,
        }
        assert client.get(path, params=filters).json() == {
            "data": [room],
            "total": 1,
            "page": 1,
            "limit": 1,
        }
        assert (
            client.get(path, params={**filters, "minCapacity": 5}).json()["total"] == 0
        )
        edited = client.patch(
            detail,
            headers=manager,
            json={
                "active": False,
                "photos": ["https://example.org/room"],
                "metadata": {},
            },
        ).json()
        assert (
            edited["active"] is False
            and edited["photos"] == ["https://example.org/room"]
            and edited["metadata"] == {}
        )
        assert client.get(path, params=filters).json()["total"] == 0
        assert client.get(path, params={**filters, "activeOnly": "false"}).json()[
            "data"
        ] == [edited]
        assert client.delete(detail, headers=reader).status_code == 403
        assert client.delete(detail, headers=manager).status_code == 204
        assert client.get(detail).status_code == 404
