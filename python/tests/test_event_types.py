"""Verify event catalogs, recurring windows, and public availability."""

import asyncio
import secrets

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.event_types import AvailabilityRule, EventTypes
from molecule_api.server import EVENT_TYPE, USER, create_app


def test_event_type_routes_and_atomic_replacement(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER, EVENT_TYPE])) as client:
        accounts = []
        for username in ("event-host", "event-other"):
            result = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert result.status_code == 201
            accounts.append(result)
        owner_id = accounts[0].json()["user"]["id"]
        owner, other = (
            {"Authorization": item.headers["authorization"]} for item in accounts
        )
        client.cookies.clear()

        base = "/api/event-types"
        assert client.get(base).status_code == 401
        assert (
            client.post(
                base, headers=owner, json={"name": "Bad", "slug": "-invalid"}
            ).status_code
            == 400
        )
        created = client.post(
            base,
            headers=owner,
            json={
                "name": "Meet",
                "slug": "contact-me",
                "location_kind": "custom",
                "location_value": {"type": "call"},
                "buffer_before_minutes": 5,
                "buffer_after_minutes": 10,
            },
        )
        assert created.status_code == 201
        entry = created.json()
        assert entry["is_active"] is True and entry["duration_minutes"] == 30
        assert entry["location_value"] == {"type": "call"}
        private_url = f"{base}/{entry['id']}"
        published_url = f"{base}/by-slug/contact-me"
        slots_url = f"{published_url}/availability"
        rules_url = f"{base}/availability/rules"
        assert client.get(published_url).json() == {"eventType": entry}
        assert client.get(private_url, headers=other).status_code == 404
        assert (
            client.put(
                private_url, headers=other, json={"is_active": False}
            ).status_code
            == 404
        )
        assert client.delete(private_url, headers=other).status_code == 404
        assert client.get(base, headers=other).json() == []
        assert client.get(rules_url).status_code == 401
        assert client.get(slots_url).status_code == 400
        assert (
            client.get(slots_url, params={"date": "2026-03-02"}).json()["slots"] == []
        )

        rule = {
            "day_of_week": 1,
            "start_minute": 540,
            "end_minute": 660,
            "timezone": "UTC",
        }
        replacement = client.put(
            rules_url, headers=owner, json=[{**rule, "day_of_week": 3}, rule]
        )
        assert replacement.status_code == 200
        assert [row["day_of_week"] for row in replacement.json()] == [1, 3]
        assert client.get(rules_url, headers=other).json() == []
        assert (
            client.put(
                rules_url, headers=owner, json=[{**rule, "end_minute": 539}]
            ).status_code
            == 400
        )
        assert client.get(rules_url, headers=owner).json() == replacement.json()
        monday = client.get(slots_url, params={"date": "2026-03-02"})
        assert monday.json() == {
            "duration_minutes": 30,
            "slots": [
                {
                    "start": "2026-03-02T09:00:00.000Z",
                    "end": "2026-03-02T09:30:00.000Z",
                    "available": True,
                },
                {
                    "start": "2026-03-02T09:45:00.000Z",
                    "end": "2026-03-02T10:15:00.000Z",
                    "available": True,
                },
            ],
        }
        assert (
            client.get(slots_url, params={"date": "2026-03-03"}).json()["slots"] == []
        )

        async def replace_concurrently():
            events = bonds.require("event-type", as_type=EventTypes)
            await asyncio.gather(
                events.replace_rules(owner_id, [AvailabilityRule(**rule)]),
                events.replace_rules(
                    owner_id, [AvailabilityRule(**{**rule, "day_of_week": 4})]
                ),
            )
            return await events.list_rules(owner_id)

        assert client.portal is not None
        resulting = client.portal.call(replace_concurrently)
        assert len(resulting) == 1 and resulting[0]["day_of_week"] in (1, 4)
        retired = client.put(
            private_url,
            headers=owner,
            json={"is_active": False, "location_value": "contact phone"},
        )
        assert retired.status_code == 200
        assert retired.json()["location_value"] == "contact phone"
        assert client.get(private_url, headers=owner).json()["is_active"] is False
        assert client.get(base, headers=owner).json()[0]["id"] == entry["id"]
        assert client.get(published_url).status_code == 404
        assert client.get(slots_url, params={"date": "2026-03-02"}).status_code == 404
        assert client.delete(private_url, headers=owner).status_code == 204
