"""Verify authenticated address and task resources across both SQL bonds."""

import asyncio
import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.addresses import Addresses
from molecule_api.server import ADDRESS, TASK, USER, create_app

_ADDRESS = {
    "label": "Office",
    "recipientName": "Test recipient",
    "line1": "42 Sample Street",
    "city": "Example",
    "postalCode": "12345",
    "countryIso": "us",
}


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def _owner_headers(client):
    headers = []
    for username in ("resource-owner", "resource-other"):
        result = client.post(
            "/api/users", json={"username": username, "password": "valid-password"}
        )
        assert result.status_code == 201
        headers.append({"Authorization": result.headers["authorization"]})
    client.cookies.clear()
    return headers


async def test_addresses_keep_one_default_per_kind_after_concurrent_writes(
    resource_database,
):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [ADDRESS])
    addresses = bonds.require("address", as_type=Addresses)
    owner = str(uuid4())
    other = str(uuid4())

    async with app.router.lifespan_context(app):
        created = await asyncio.gather(
            *(
                addresses.create(
                    owner,
                    {**_ADDRESS, "isDefaultShipping": True, "isDefaultBilling": True},
                )
                for _ in range(6)
            )
        )
        third_party = await addresses.create(
            other, {**_ADDRESS, "isDefaultShipping": True}
        )
        assert await addresses.count(owner) == 6
        async with asyncio.TaskGroup() as group:
            for record in created:
                group.create_task(
                    addresses.set_default(owner, record["id"], "shipping")
                )
        records = await addresses.list(owner)
        assert sum(row["isDefaultBilling"] for row in records) == 1
        assert sum(row["isDefaultShipping"] for row in records) == 1
        assert await addresses.get_default(owner, "shipping") == records[0]
        assert await addresses.get_default(other, "shipping") == third_party


def test_address_routes_isolate_owners_and_keep_defaults_independent(resource_database):
    with TestClient(create_app(_bonds(resource_database), [USER, ADDRESS])) as client:
        owner, other = _owner_headers(client)
        url = "/api/addresses"
        assert client.get(url).status_code == 401
        assert (
            client.post(
                url, headers=owner, json={**_ADDRESS, "countryIso": "USA"}
            ).json()["errorKey"]
            == "address.error.validationFailed"
        )
        assert (
            client.post(
                url, headers=owner, json={**_ADDRESS, "label": None}
            ).status_code
            == 400
        )
        first = client.post(
            url, headers=owner, json={**_ADDRESS, "isDefaultBilling": True}
        )
        second = client.post(
            url,
            headers=owner,
            json={**_ADDRESS, "label": "Home", "isDefaultShipping": True},
        )
        assert first.status_code == second.status_code == 201
        original, newest = first.json(), second.json()
        assert original["countryIso"] == "US" and original["isDefaultBilling"] is True
        assert [row["id"] for row in client.get(url, headers=owner).json()["data"]] == [
            newest["id"],
            original["id"],
        ]
        assert client.get(url, headers=other).json() == {"data": []}
        target = f"{url}/{original['id']}"
        assert client.get(target, headers=other).status_code == 404
        assert (
            client.patch(target, headers=other, json={"label": "Hidden"}).status_code
            == 404
        )
        assert (
            client.post(
                f"{target}/default", headers=other, json={"kind": "shipping"}
            ).status_code
            == 404
        )
        assert client.delete(target, headers=other).status_code == 404
        moved = client.post(
            f"{target}/default", headers=owner, json={"kind": "shipping"}
        )
        assert moved.status_code == 204
        rows = client.get(url, headers=owner).json()["data"]
        assert rows[0]["id"] == original["id"] and rows[0]["isDefaultBilling"]
        assert not rows[1]["isDefaultShipping"]
        changed = client.patch(
            target, headers=owner, json={"countryIso": "gb", "isDefaultBilling": False}
        )
        assert (
            changed.json()["countryIso"] == "GB"
            and changed.json()["isDefaultBilling"] is False
        )
        assert client.delete(target, headers=owner).status_code == 204
        assert client.get(target, headers=owner).status_code == 404


def test_task_routes_filter_order_complete_and_reorder(resource_database):
    with TestClient(create_app(_bonds(resource_database), [USER, TASK])) as client:
        owner, other = _owner_headers(client)
        url = "/api/tasks"
        today = datetime.now(UTC).date()
        tomorrow = (today + timedelta(days=1)).isoformat()
        assert client.get(url).status_code == 401
        assert (
            client.post(
                url, headers=owner, json={"title": "Bad", "priority": 5}
            ).status_code
            == 400
        )
        assert (
            client.post(
                url, headers=owner, json={"title": "Bad", "position": "2"}
            ).status_code
            == 400
        )
        assert client.get(url, headers=owner, params={"limit": 501}).status_code == 400
        rows = []
        for title, options in (
            (
                "Today",
                {
                    "due_date": today.isoformat(),
                    "position": 3.5,
                    "recurrence_rule": "every 2 weeks",
                },
            ),
            ("Later", {"due_date": tomorrow, "position": 1}),
            ("Undated", {"priority": 1}),
        ):
            result = client.post(url, headers=owner, json={"title": title, **options})
            assert result.status_code == 201
            rows.append(result.json())
        first, second, third = rows
        assert first["recurring"] == "weekly" and first["due_date"] == today.isoformat()
        assert first["position"] == 3.5 and first["priority"] == 4
        assert first["completed"] is False and first["completed_at"] is None
        assert third["due_date"] is None
        assert [row["id"] for row in client.get(url, headers=owner).json()] == [
            second["id"],
            first["id"],
            third["id"],
        ]
        assert [
            row["id"]
            for row in client.get(url, headers=owner, params={"filter": "today"}).json()
        ] == [first["id"]]
        assert [
            row["id"]
            for row in client.get(
                url, headers=owner, params={"filter": "upcoming"}
            ).json()
        ] == [
            second["id"],
            first["id"],
        ]
        assert client.get(url, headers=other).json() == []
        entry = f"{url}/{first['id']}"
        assert client.get(entry, headers=other).json() == {"error": "Task not found"}
        assert (
            client.put(entry, headers=other, json={"title": "Private"}).status_code
            == 404
        )
        assert client.delete(entry, headers=other).status_code == 404

        finished = client.put(entry, headers=owner, json={"is_completed": True}).json()
        assert finished["completed"] and finished["completed_at"]
        assert (
            client.put(entry, headers=owner, json={"is_completed": True}).json()[
                "completed_at"
            ]
            == finished["completed_at"]
        )
        assert client.get(url, headers=owner, params={"filter": "today"}).json() == []
        assert [
            row["id"]
            for row in client.get(
                url, headers=owner, params={"completed": "true"}
            ).json()
        ] == [first["id"]]
        reopened = client.put(
            entry,
            headers=owner,
            json={"is_completed": False, "parent_id": second["id"]},
        ).json()
        assert not reopened["completed"] and reopened["completed_at"] is None
        assert [
            row["id"]
            for row in client.get(
                url, headers=owner, params={"parent_id": second["id"]}
            ).json()
        ] == [first["id"]]
        unrelated = client.post(
            url, headers=other, json={"title": "Other account"}
        ).json()
        updated = client.post(
            f"{url}/reorder",
            headers=owner,
            json={
                "tasks": [
                    {"id": first["id"], "position": -2.25},
                    {"id": second["id"], "position": 0.25},
                    {"id": unrelated["id"], "position": 97},
                ]
            },
        )
        assert updated.json() == {"updated": 2}
        assert [
            row["id"]
            for row in client.get(url, headers=owner, params={"limit": 2}).json()
        ] == [
            first["id"],
            second["id"],
        ]
        assert client.get(url, headers=other).json()[0]["position"] == 0
        assert client.delete(entry, headers=owner).status_code == 204
        assert client.get(entry, headers=owner).status_code == 404
