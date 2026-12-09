"""Device service lifecycle and public push keys on both database bonds."""

import asyncio
from uuid import uuid4

import httpx

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import JwtSessionTokens
from molecule_api.bonds.push_capture import PushCapture
from molecule_api.database import DataStore
from molecule_api.resources.device_service import DeviceService
from molecule_api.server import DEVICE, create_app


async def test_device_service_and_route_share_live_revocations(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    material = uuid4().hex + uuid4().hex
    bonds.bond("jwt", JwtSessionTokens(material, material, "HS256"))
    app = create_app(bonds, [DEVICE])
    service = bonds.require("device", as_type=DeviceService)
    store = DataStore(resource_database)

    async with app.router.lifespan_context(app):
        user = str(uuid4())
        names = await asyncio.gather(
            *(service.create_or_update(user, "shared device") for _ in range(4))
        )
        [main] = set(names)
        assert main and await service.exists(main)
        assert await store.count("devices", userId=user) == 1
        assert await service.create_or_update(user, "shared device") == main
        await service.update_last_seen(main)
        extra = await service.create_or_update(user, "spare device")
        assert extra and main != extra
        other_user = str(uuid4())
        unrelated = await service.create_or_update(other_user, "different account")
        assert unrelated and unrelated not in [main, extra]
        await store.update(
            "devices",
            {
                "pushPlatform": "web",
                "pushSubscription": {"endpoint": "https://push.example.test/fixture"},
                "hasPushSubscription": True,
            },
            id=main,
        )
        [subscription] = await service.get_with_push_subscription(user)
        assert subscription["id"] == main and subscription["pushPlatform"] == "web"
        assert subscription["pushSubscription"] == {
            "endpoint": "https://push.example.test/fixture"
        }
        events = []
        unsubscribe = service.on_revoked(events.append)
        await service.delete_others_by_user_id(user, main)
        assert events == [None]
        assert await service.exists(main) and not await service.exists(extra)
        sessions = app.state.sessions
        token = sessions.issue(sessions.claims(user, main))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://device.test"
        ) as client:
            headers = {"Authorization": f"Bearer {token}"}
            assert (await client.get("/api/devices", headers=headers)).json()[0][
                "id"
            ] == main
            for platform, subscription_data in (
                ("fcm", {"registrationType": "FCM", "registrationId": "mobile"}),
                ("apn", {"registrationId": "apple"}),
                (
                    None,
                    {
                        "endpoint": "https://push.example.test/web",
                        "keys": {"p256dh": "example", "auth": "example"},
                    },
                ),
            ):
                changed = await client.patch(
                    f"/api/devices/{main}",
                    headers=headers,
                    json={
                        "pushPlatform": platform,
                        "pushSubscription": subscription_data,
                        "hasPushSubscription": True,
                    },
                )
                assert changed.status_code == 200
                assert changed.json()["props"]["pushSubscription"] == subscription_data
            deleted = await client.delete(f"/api/devices/{main}", headers=headers)
            assert deleted.status_code == 200 and deleted.json() == {
                "props": {"id": main}
            }
            assert events == [None, main]
            assert not await service.exists(main)
            assert (
                await client.get("/api/devices", headers=headers)
            ).status_code == 401
        unsubscribe()
        await service.delete_by_user_id(other_user)
        assert not await service.exists(unrelated) and events == [None, main]


async def test_device_push_public_key_follows_current_bond(resource_database):
    class HostedPush(PushCapture):
        def __init__(self, *, failing=False):
            super().__init__()
            self.failing = failing

        async def fetch_public_key(self):
            if self.failing:
                raise RuntimeError("fixture credential bearing diagnostics")
            return "public-subscription-fixture"

    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    material = uuid4().hex + uuid4().hex
    bonds.bond("jwt", JwtSessionTokens(material, material, "HS256"))
    app = create_app(bonds, [DEVICE])
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://device.test"
        ) as client,
    ):
        path = "/api/devices/push/public-key"
        unconfigured = await client.get(path)
        assert (
            unconfigured.status_code == 404
            and unconfigured.json()["errorKey"] == "device.error.pushNotConfigured"
        )
        bonds.bond("push-notifications", PushCapture())
        assert (await client.get(path)).status_code == 503
        bonds.bond("push-notifications", HostedPush(failing=True))
        failure = await client.get(path)
        assert failure.status_code == 503 and "diagnostics" not in failure.text
        bonds.bond("push-notifications", HostedPush())
        configured = await client.get(path)
        assert configured.status_code == 200 and configured.json() == {
            "publicKey": "public-subscription-fixture"
        }
