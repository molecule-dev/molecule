"""Verify public health views and admin operations with both database bonds."""

import secrets
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.custom_permissions import CustomPermissions
from molecule_api.resources.status_page import StatusPage
from molecule_api.server import STATUS_PAGE, USER, create_app


class CaptureAnalytics:
    def __init__(self):
        self.events = []

    async def track(self, event):
        self.events.append(event)

    async def identify(self, _user):
        pass

    async def page(self, _page):
        pass


def test_status_page_routes_and_admin_permissions(resource_database):
    key = secrets.token_hex(32)
    tokens = JwtSessionTokens(key, key, "HS256")
    analytics = CaptureAnalytics()
    permissions = CustomPermissions()
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", tokens)
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("analytics", analytics)
    bonds.bond("permissions", permissions)
    app = create_app(bonds, [USER, STATUS_PAGE])
    page = bonds.require("status-page", as_type=StatusPage)
    with TestClient(app) as client:
        account = client.post(
            "/api/users",
            json={"username": "status-operator", "password": "valid-password"},
        )
        assert account.status_code == 201
        client.cookies.clear()
        token = account.json()["accessToken"]
        claims = tokens.verify(token)
        user = {"Authorization": f"Bearer {token}"}
        url = "/api/status"
        assert client.get(url).json()["status"] == "operational"
        assert client.get(url + "/services").json() == []

        data = {"name": "Search", "url": "https://service.example/health"}
        assert client.post(url + "/services", json=data).status_code == 401
        assert (
            client.post(url + "/services", headers=user, json=data).status_code == 403
        )
        signed = tokens.sign({**claims, "permissions": ["status:manage"]}, 60)
        admin = {"Authorization": f"Bearer {signed}"}
        assert (
            client.post(
                url + "/services", headers=admin, json={**data, "method": "PUT"}
            ).status_code
            == 400
        )
        created = client.post(url + "/services", headers=admin, json=data)
        assert created.status_code == 201
        service = created.json()["props"]
        identifier = service["id"]
        detail = f"{url}/services/{identifier}"
        assert service["enabled"] is True and service["expectedStatus"] == 200
        assert client.get(detail).json()["props"]["recentChecks"] == []
        assert client.get(url).json()["services"][0]["status"] == "unknown"

        base = datetime(2026, 12, 1, tzinfo=UTC)
        for offset, status in ((0, "down"), (1, "degraded")):
            client.portal.call(
                page.store.create,
                "checks",
                {
                    "id": str(uuid4()),
                    "serviceId": identifier,
                    "status": status,
                    "latencyMs": 50 + offset,
                    "checkedAt": base + timedelta(seconds=offset),
                },
            )
        assert client.get(url).json()["status"] == "degraded"
        assert client.get(url + "/services").json()[0]["latestCheck"]["latencyMs"] == 51
        assert [
            check["status"]
            for check in client.get(detail).json()["props"]["recentChecks"]
        ] == ["degraded", "down"]

        client.portal.call(
            lambda: page.store.create(
                "uptimeWindows",
                {
                    "id": str(uuid4()),
                    "serviceId": identifier,
                    "window": "24h",
                    "uptimePct": 99.125,
                    "totalChecks": 800,
                    "upChecks": 793,
                    "avgLatencyMs": 12.75,
                },
            )
        )
        view = client.get(url + "/uptime", params={"serviceId": identifier}).json()
        assert Decimal(str(view[0]["uptimePct"])) == Decimal("99.125")
        assert (
            client.get(url + "/uptime", params={"serviceId": str(uuid4())}).json() == []
        )

        incident_body = {
            "serviceId": identifier,
            "title": "Search degraded",
            "severity": "major",
            "status": "investigating",
            "startedAt": "2026-12-01T00:00:02Z",
        }
        assert (
            client.post(
                url + "/incidents", headers=user, json=incident_body
            ).status_code
            == 403
        )
        incident = client.post(url + "/incidents", headers=admin, json=incident_body)
        assert incident.status_code == 201
        incident_id = incident.json()["props"]["id"]
        assert (
            client.get(url + "/incidents", params={"status": "investigating"}).json()[
                0
            ]["id"]
            == incident_id
        )
        fixed = client.patch(
            f"{url}/incidents/{incident_id}",
            headers=admin,
            json={
                "status": "resolved",
                "resolvedAt": "2026-12-01T01:00:00Z",
            },
        )
        assert (
            fixed.status_code == 200 and fixed.json()["props"]["status"] == "resolved"
        )
        assert (
            client.get(url + "/incidents", params={"status": "investigating"}).json()
            == []
        )

        client.portal.call(
            permissions.create_role,
            {
                "name": "operator",
                "permissions": [{"action": "manage", "resource": "status"}],
            },
        )
        client.portal.call(permissions.assign, f"user:{claims['userId']}", "operator")
        updated = client.patch(
            detail, headers=user, json={"enabled": False, "groupName": "Operations"}
        )
        assert (
            updated.status_code == 200 and updated.json()["props"]["enabled"] is False
        )
        assert client.get(url).json()["services"] == []
        assert client.delete(detail, headers=user).json() == {
            "props": {"id": identifier}
        }
        assert client.get(detail).status_code == 404
        assert client.get(url + "/incidents").json() == []
        assert client.get(url + "/uptime").json() == []
        assert [event["name"] for event in analytics.events] == [
            "service.created",
            "incident.created",
            "incident.updated",
            "service.updated",
            "service.deleted",
        ]
