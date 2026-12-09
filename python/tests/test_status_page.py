"""Verify public health views and admin operations with both database bonds."""

import asyncio
import json
import os
import secrets
import shutil
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.custom_permissions import CustomPermissions
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.resources.status_page import StatusPage
from molecule_api.server import STATUS_PAGE, USER, create_app


_NODE_STATUS = """
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import express from 'express';
import { setPool, setStore } from '@molecule/api-database';
import { createRequestHandler } from '@molecule/api-resource';
import { createRequestHandlerMap, routes } from './dist/index.js';

const fixture = JSON.parse(readFileSync(0, 'utf8'));
let pool, store;
if (fixture.sqlite) {
  const sqlite = await import('@molecule/api-database-sqlite');
  pool = sqlite.createPool({ path: fixture.sqlite });
  store = sqlite.createStore(pool);
} else {
  const postgres = await import('@molecule/api-database-postgresql');
  pool = postgres.pool;
  store = postgres.store;
}
setPool(pool);
setStore(store);
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  const role = req.headers['x-status-fixture-role'];
  if (role) res.locals.session = {
    userId: fixture.user,
    permissions: role === 'operator' ? ['status:manage'] : [],
  };
  next();
});
const handlers = createRequestHandlerMap(createRequestHandler);
for (const route of routes)
  app[route.method](route.path, ...route.middlewares.map(name => handlers[name]), handlers[route.handler]);
app.use((error, _req, res, _next) => {
  const tagged = typeof error?.statusCode === 'number' && typeof error?.errorKey === 'string';
  res.status(tagged ? error.statusCode : 500).json(
    tagged ? { error: error.message, errorKey: error.errorKey } : { error: 'Status fixture failed' },
  );
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
try {
  const result = [];
  for (const call of fixture.calls) {
    const headers = {'content-type':'application/json'};
    if (call.role) headers['x-status-fixture-role'] = call.role;
    const response = await fetch(origin + '/status' + call.path, {
      method: call.method, headers,
      body: call.body ? JSON.stringify(call.body) : undefined,
    });
    result.push([response.status, await response.json()]);
  }
  process.stdout.write(JSON.stringify(result));
} finally {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await pool.end();
}
"""


async def test_original_status_routes_share_live_database(resource_database, tmp_path):
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_STATUS_PAGE_JS_DIR")
    if not node or not fixture:
        pytest.skip("The compiled TypeScript status-page fixture is required")
    env = {"PATH": os.environ.get("PATH", os.defpath), "TZ": "UTC"}
    connection = {}
    if resource_database.provider == "sqlite":
        path = tmp_path / "status.sqlite"
        database = SQLitePool(str(path))
        connection["sqlite"] = str(path)
    else:
        database = resource_database
        url = urlsplit(database._dsn)
        parameters = dict(parse_qsl(url.query))
        parameters["options"] = f"-c search_path={parameters.pop('search_path')}"
        env["DATABASE_URL"] = urlunsplit(url._replace(query=urlencode(parameters)))

    bonds = BondRegistry()
    key = secrets.token_hex(32)
    tokens = JwtSessionTokens(key, key, "HS256")
    bonds.bond("database", database)
    bonds.bond("jwt", tokens)
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, STATUS_PAGE])
    status = bonds.require("status-page", as_type=StatusPage)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://status.test") as client,
    ):
        account = await client.post(
            "/api/users", json={"username": "wire-status", "password": "valid-password"}
        )
        client.cookies.clear()
        access = account.json()["accessToken"]
        claims = tokens.verify(access)
        operator = tokens.sign({**claims, "permissions": ["status:manage"]}, 60)
        admin = {"Authorization": f"Bearer {operator}"}

        async def original(*calls):
            helper = await asyncio.create_subprocess_exec(
                node, "--input-type=module", "--eval", _NODE_STATUS,
                cwd=fixture, env=env, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            )
            payload = json.dumps({**connection, "user": account.json()["props"]["id"], "calls": calls})
            output, _ = await asyncio.wait_for(helper.communicate(payload.encode()), 25)
            assert helper.returncode == 0, "The original status-page router did not complete"
            return json.loads(output)

        data = {"name": "Cache", "url": "https://service.example/health"}
        create = {"path": "/services", "method": "POST", "body": data}
        anonymous, viewer, invalid, created = await original(
            create,
            {**create, "role": "viewer"},
            {**create, "role": "operator", "body": {**data, "url": "file:///private"}},
            {**create, "role": "operator"},
        )
        assert [entry[0] for entry in (anonymous, viewer, invalid, created)] == [401, 403, 400, 201]
        denied = await client.post("/api/status/services", json=data)
        member = await client.post("/api/status/services", json=data, headers={"Authorization": f"Bearer {access}"})
        assert [denied.status_code, denied.json()] == anonymous
        assert [member.status_code, member.json()] == viewer

        identifier = created[1]["props"]["id"]
        path = f"/services/{identifier}"
        changed = await client.patch("/api/status" + path, json={"method": "HEAD"}, headers=admin)
        assert changed.status_code == 200
        timestamp = datetime(2026, 12, 1, tzinfo=UTC)
        await status.store.create(
            "checks", {
                "id": str(uuid4()), "serviceId": identifier, "status": "degraded",
                "latencyMs": 42, "checkedAt": timestamp,
            },
        )
        incident = {
            "serviceId": identifier, "title": "Cache degradation", "severity": "minor",
            "status": "investigating", "startedAt": "2026-12-01T00:00:00Z",
        }
        summary, details, services, uptime, missing, posted, patched = await original(
            {"path": ""}, {"path": path}, {"path": "/services"},
            {"path": f"/uptime?serviceId={identifier}"},
            {"path": "/incidents", "method": "POST", "role": "operator", "body": {**incident, "serviceId": str(uuid4())}},
            {"path": "/incidents", "method": "POST", "role": "operator", "body": incident},
            {"path": path, "method": "PATCH", "role": "operator", "body": {"name": "Renamed"}},
        )
        assert [entry[0] for entry in (summary, details, services, uptime, missing, posted, patched)] == [
            200, 200, 200, 200, 404, 201, 200,
        ]
        native_summary = (await client.get("/api/status")).json()
        assert native_summary["status"] == summary[1]["status"] == "degraded"
        assert native_summary["services"][0]["latencyMs"] == summary[1]["services"][0]["latencyMs"] == 42
        assert details[1]["props"]["method"] == services[1][0]["method"] == "HEAD"
        assert (await client.get("/api/status" + path)).json()["props"]["name"] == "Renamed"
        incident_id = posted[1]["props"]["id"]
        native = await client.patch(
            f"/api/status/incidents/{incident_id}", json={"status": "monitoring"}, headers=admin
        )
        assert native.status_code == 200
        incidents, resolved, removed = await original(
            {"path": "/incidents?status=monitoring"},
            {"path": f"/incidents/{incident_id}", "method": "PATCH", "role": "operator", "body": {"status": "resolved"}},
            {"path": path, "method": "DELETE", "role": "operator"},
        )
        assert incidents[0] == resolved[0] == removed[0] == 200
        assert incidents[1][0]["id"] == incident_id
        assert resolved[1]["props"]["status"] == "resolved"
        assert removed[1] == {"props": {"id": identifier}}
        assert (await client.get("/api/status/incidents")).json() == []
        assert (await client.get("/api/status" + path)).status_code == 404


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
