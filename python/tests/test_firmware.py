"""Private firmware release and fleet status contracts over the service databases."""

from secrets import token_hex
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.firmware import DatabaseFirmwareDevices, Firmware
from molecule_api.server import FIRMWARE, USER, create_app

_IOT_SCHEMA = """
CREATE TABLE iot_devices (
    id UUID PRIMARY KEY, owner_id UUID NOT NULL, firmware_version TEXT, updated_at TIMESTAMPTZ
);
CREATE TABLE fleets (id UUID PRIMARY KEY, owner_id UUID NOT NULL);
CREATE TABLE fleet_memberships (id UUID PRIMARY KEY, fleet_id UUID NOT NULL, device_id UUID NOT NULL);
CREATE TABLE device_commands (
    id UUID PRIMARY KEY, device_id UUID NOT NULL, command_type TEXT NOT NULL,
    payload JSONB NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL,
    result JSONB, error_message TEXT, acknowledged_at TIMESTAMPTZ, completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
"""


def test_firmware_versions_rollouts_and_device_scopes(resource_database):
    key = token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, FIRMWARE])
    with TestClient(app) as client:

        def sign_up():
            response = client.post(
                "/api/users",
                json={
                    "username": "firmware-" + uuid4().hex[:14],
                    "password": "valid-password",
                },
            )
            assert response.status_code == 201
            client.cookies.clear()
            record = response.json()
            return record["user"]["id"], {
                "Authorization": "Bearer " + record["accessToken"]
            }

        owner, session = sign_up()
        other, unrelated = sign_up()
        first, second, foreign, fleet = (str(uuid4()) for _ in range(4))
        tokens = bonds.require("device-auth-token")

        async def seed():
            await resource_database.migrate([_IOT_SCHEMA])
            for device, account in ((first, owner), (second, owner), (foreign, other)):
                await app.state.store.create(
                    "iot_devices", {"id": device, "owner_id": account}
                )
            await app.state.store.create("fleets", {"id": fleet, "owner_id": owner})
            for device in (first, second, foreign):
                await app.state.store.create(
                    "fleet_memberships",
                    {"id": str(uuid4()), "fleet_id": fleet, "device_id": device},
                )
            return [
                await tokens.issue(device, scopes=scopes)
                for device, scopes in (
                    (first, ["firmware:device-status"]),
                    (second, ["firmware:device-status"]),
                    (foreign, ["firmware:device-status"]),
                    (first, ["device:read"]),
                )
            ]

        one, two, cross_owner, unscoped = client.portal.call(seed)
        root = "/api/firmware"
        assert client.get(root).status_code == 401
        assert (
            client.get(root, params={"limit": 999}, headers=session).status_code == 400
        )
        assert (
            client.post(
                root, json={"version": "", "device_type": "sensor"}, headers=session
            ).status_code
            == 400
        )
        created = client.post(
            root,
            json={
                "version": "2.1.0",
                "device_type": "sensor",
                "download_url": "https://files.example.test/firmware.bin",
                "checksum": "fixture-sha",
                "file_size": "48",
            },
            headers=session,
        )
        assert created.status_code == 201
        version = created.json()
        assert (
            version["status"] == "draft"
            and version["file_size"] == 48
            and version["released_at"] is None
        )
        version_path = f"{root}/{version['id']}"
        assert client.get(version_path, headers=unrelated).status_code == 404
        assert (
            client.put(
                version_path, headers=unrelated, json={"release_notes": "foreign edit"}
            ).status_code
            == 404
        )
        edited = client.put(
            version_path,
            headers=session,
            json={"release_notes": "local test", "owner_id": other},
        ).json()
        assert edited["owner_id"] == owner and edited["release_notes"] == "local test"
        rollouts = root + "/rollouts"
        payload = {
            "firmware_id": version["id"],
            "device_ids": [first, foreign],
            "fleet_id": fleet,
            "strategy": "canary",
        }
        assert (
            client.post(rollouts, json=payload, headers=session).json()["errorKey"]
            == "firmware.notPublished"
        )
        published = client.post(version_path + "/publish", headers=session).json()
        assert published["status"] == "published" and published["released_at"].endswith(
            "Z"
        )
        assert client.post(rollouts, json=payload, headers=unrelated).status_code == 404
        assert (
            client.post(
                rollouts,
                json={**payload, "device_ids": [foreign], "fleet_id": None},
                headers=session,
            ).status_code
            == 400
        )
        created_rollout = client.post(rollouts, json=payload, headers=session)
        assert created_rollout.status_code == 201
        rollout = created_rollout.json()
        assert rollout["strategy"] == "canary" and set(rollout["device_ids"]) == {
            first,
            second,
        }
        assert rollout["target_count"] == 2 and rollout["status"] == "active"
        assert client.get(rollouts + "/list", headers=unrelated).json() == []
        assigned = client.portal.call(app.state.store.find_many, "device_commands")
        assert {item["device_id"] for item in assigned} == {first, second}
        assert all(item["command_type"] == "firmware_update" for item in assigned)

        def report(device, auth_token, state):
            return client.post(
                f"{rollouts}/{rollout['id']}/devices/{device}/status",
                headers={"Authorization": "Bearer " + auth_token},
                json={"status": state},
            )

        assert report(first, unscoped.plaintext, "completed").status_code == 401
        assert report(first, two.plaintext, "completed").status_code == 403
        assert report(foreign, cross_owner.plaintext, "completed").status_code == 404
        assert report(first, one.plaintext, "invalid").status_code == 400
        assert report(first, one.plaintext, "completed").json() == {"ok": True}
        assert report(first, one.plaintext, "completed").json() == {"ok": True}
        progress = client.get(rollouts + "/list", headers=session).json()[0]
        assert (progress["completed_count"], progress["progress_percent"]) == (1, 50)
        assert report(second, two.plaintext, "failed").status_code == 200
        complete = client.get(
            rollouts + "/list", headers=session, params={"status": "failed"}
        ).json()[0]
        assert (
            complete["status"],
            complete["completed_count"],
            complete["failed_count"],
            complete["progress_percent"],
        ) == ("failed", 1, 1, 100)
        devices = client.portal.call(app.state.store.find_many, "iot_devices")
        assert {item["id"]: item["firmware_version"] for item in devices} == {
            first: "2.1.0",
            second: None,
            foreign: None,
        }


async def test_firmware_rollout_rolls_back_if_a_command_cannot_be_queued(
    resource_database,
):
    key = token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    app = create_app(bonds, [FIRMWARE])
    owner, first, second = (str(uuid4()) for _ in range(3))

    class DisconnectedDevices(DatabaseFirmwareDevices):
        async def enqueue(self, device, payload, now):
            if device == second:
                raise RuntimeError("temporary fixture queue failure")
            return await super().enqueue(device, payload, now)

    async with app.router.lifespan_context(app):
        await resource_database.migrate([_IOT_SCHEMA])
        store = app.state.store
        for device in (first, second):
            await store.create("iot_devices", {"id": device, "owner_id": owner})
        firmware = Firmware(store, devices=DisconnectedDevices(store))
        version = await firmware.create_firmware_for_owner(
            owner, {"version": "1.0", "device_type": "sensor"}
        )
        await firmware.publish_firmware_for_owner(owner, version["id"])
        with pytest.raises(RuntimeError, match="temporary fixture queue failure"):
            await firmware.create_rollout_for_owner(
                owner, version["id"], device_ids=[first, second]
            )
        assert await store.count("firmware_rollouts") == 0
        assert await store.count("firmware_update_tasks") == 0
        assert await store.count("device_commands") == 0
