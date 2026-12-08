"""Notification inbox ownership and both preference contracts in each database."""

import asyncio
import json
import secrets
import subprocess
from pathlib import Path
from shutil import which

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.database_notifications import DatabaseNotificationCenter
from molecule_api.database import DataStore
from molecule_api.notification_center import NotificationCenter
from molecule_api.resources.notification_preferences import NotificationPreferences
from molecule_api.resources.notifications import NotificationRoutes, get_session_user_id
from molecule_api.server import NOTIFICATION, NOTIFICATION_PREFERENCES, USER, create_app
from molecule_api.session import Session


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    provider = DatabaseNotificationCenter.for_application(database)
    center = NotificationCenter(bonds)
    assert not center.has_provider()
    center.set_provider(provider)
    assert center.has_provider() and center.get_provider() is provider
    return bonds, center


def _accounts(client):
    accounts = []
    for username in ["notice-owner", "notice-reader"]:
        response = client.post(
            "/api/users", json={"username": username, "password": "valid-password"}
        )
        assert response.status_code == 201
        accounts.append(
            (
                response.json()["user"]["id"],
                {"Authorization": response.headers["authorization"]},
            )
        )
    client.cookies.clear()
    return accounts


def test_notification_routes_and_inbox_preferences(resource_database):
    bonds, center = _bonds(resource_database)
    with TestClient(create_app(bonds, [USER, NOTIFICATION])) as client:
        (owner_id, owner), (reader_id, reader) = _accounts(client)
        assert client.get("/api/notifications").json() == {"error": "Unauthorized"}
        assert client.portal is not None

        async def seed():
            return await center.send_bulk(
                [
                    {
                        "userId": owner_id,
                        "notification": {
                            "type": "release",
                            "title": "Deploy",
                            "body": "Done",
                            "data": {"live": True},
                            "channels": ["inApp", "email"],
                        },
                    },
                    {
                        "userId": owner_id,
                        "notification": {
                            "type": "task",
                            "title": "Review",
                            "body": "Ready",
                        },
                    },
                    {
                        "userId": reader_id,
                        "notification": {
                            "type": "release",
                            "title": "Private",
                            "body": "Reader only",
                        },
                    },
                ]
            )

        deploy, review, other = client.portal.call(seed)
        url = "/api/notifications"
        results = client.get(
            url, headers=owner, params={"read": "false", "type": "release", "limit": 1}
        )
        page = results.json()
        assert page["total"] == 1 and page["limit"] == 1 and page["offset"] == 0
        [notice] = page["items"]
        assert notice["id"] == deploy["id"] and notice["userId"] == owner_id
        assert notice["data"] == {"live": True} and notice["createdAt"].endswith("Z")
        assert client.get(f"{url}/unread-count", headers=owner).json() == {"count": 2}
        assert client.get(url, headers=reader).json()["items"][0]["id"] == other["id"]
        assert (
            client.post(f"{url}/{deploy['id']}/read", headers=reader).status_code == 404
        )
        assert client.delete(f"{url}/{deploy['id']}", headers=reader).status_code == 404
        assert client.delete(f"{url}/invalid", headers=owner).status_code == 404
        assert (
            client.post(f"{url}/{deploy['id']}/read", headers=owner).status_code == 204
        )
        assert client.get(f"{url}/unread-count", headers=owner).json() == {"count": 1}
        assert client.post(f"{url}/read-all", headers=owner).status_code == 204
        assert client.get(f"{url}/unread-count", headers=owner).json() == {"count": 0}
        assert client.delete(f"{url}/{review['id']}", headers=owner).status_code == 204
        assert client.get(url, headers=owner).json()["total"] == 1

        path = f"{url}/preferences"
        defaults = {"email": True, "push": True, "sms": False, "channels": {}}
        assert client.get(path, headers=owner).json() == defaults
        assert (
            client.put(path, headers=owner, json={"push": "false"}).status_code == 400
        )
        assert (
            client.put(
                path,
                headers=owner,
                json={"email": False, "channels": {"release": True}},
            ).status_code
            == 204
        )

        async def concurrent_patch():
            await asyncio.gather(
                center.set_preferences(owner_id, {"push": False}),
                center.set_preferences(owner_id, {"sms": True}),
            )

        client.portal.call(concurrent_patch)
        assert client.get(path, headers=owner).json() == {
            "email": False,
            "push": False,
            "sms": True,
            "channels": {"release": True},
        }
        assert client.get(path, headers=reader).json() == defaults


def test_notification_pagination_and_mount_match_typescript(
    resource_database, monkeypatch
):
    node = which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/resources/notification/src"
    )
    if not node or not source.is_dir():
        pytest.skip("Node and the original notification routes are required")
    cases = [
        [],
        [("limit", "0x2"), ("offset", "2.9"), ("read", "true"), ("type", "release")],
        [("limit", "Infinity"), ("offset", "bad"), ("read", "false")],
        [("limit", "-4"), ("offset", "-3"), ("type", "")],
        [("limit", "2000"), ("offset", "0b11")],
        [
            ("limit", "2"),
            ("limit", "3"),
            ("read", "true"),
            ("read", "false"),
            ("type", "release"),
            ("type", "task"),
        ],
    ]
    run = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        const base = process.argv[1];
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === '../utilities.js' && context.parentURL?.startsWith(base)) {
            return next('../utilities.ts', context);
          }
          if (specifier === '@molecule/api-notification-center') return next(
            'data:text/javascript,export const getAll = async (_,options) => options;', context);
          return next(specifier, context);
        } });
        const { list } = await import(base + '/handlers/list.ts');
        const { getSessionUserId } = await import(base + '/utilities.ts');
        const { routes } = await import(base + '/routes.ts');
        const answers = [];
        for (const pairs of JSON.parse(readFileSync(0, 'utf8'))) {
          const query = {};
          for (const [k,value] of pairs) query[k] = k in query ? [...[query[k]].flat(), value] : value;
          await list({ query }, { locals: { session: { userId: 'fixture' } }, json: value => answers.push(value) });
        }
        console.log(JSON.stringify({ answers, routes: routes.map(r => [r.method.toUpperCase(), r.path]),
          sessions: [undefined, {}, { userId: '' }, { userId: 'fixture' }].map(session => getSessionUserId({ locals: { session } })) }));
        """,
            source.as_uri(),
        ],
        input=json.dumps(cases),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env={},
    )
    expected = json.loads(run.stdout)
    bonds, center = _bonds(resource_database)
    provider = center.get_provider()

    async def echo_query(_user_id, options):
        return options

    monkeypatch.setattr(provider, "get_all", echo_query)
    app = create_app(bonds, [USER, NOTIFICATION])
    with TestClient(app) as client:
        (_, owner), _ = _accounts(client)
        assert [
            client.get("/api/notifications", headers=owner, params=case).json()
            for case in cases
        ] == expected["answers"]
    router = NotificationRoutes(provider, app.state.sessions).router()
    assert sorted(
        (method, route.path.replace("{id}", ":id"))
        for route in router.routes
        for method in route.methods
    ) == sorted(map(tuple, expected["routes"]))
    empty = Session("", "device", None)
    viewer = Session("fixture", "device", None)
    assert [
        get_session_user_id(session) for session in (None, None, empty, viewer)
    ] == expected["sessions"]


def test_per_event_preferences_validate_patch_and_merge_concurrent_changes(
    resource_database,
):
    bonds, _ = _bonds(resource_database)
    service = NotificationPreferences(DataStore(resource_database))
    with TestClient(create_app(bonds, [USER, NOTIFICATION_PREFERENCES])) as client:
        (owner_id, owner), (_, reader) = _accounts(client)
        url = "/api/me/notification-preferences"
        assert client.get(url).status_code == 401
        assert client.get(url, headers=owner).json() == {"preferences": {}}
        assert client.portal is not None
        assert client.portal.call(service.is_enabled, owner_id, "release.ready", "sms")
        for invalid in [
            [],
            {"": {"push": False}},
            {"release.ready": {"push": "off"}},
            {"release.ready": {"fax": True}},
        ]:
            assert (
                client.put(url, headers=owner, json=invalid).json()["errorKey"]
                == "notificationsPreferences.error.validationFailed"
            )

        async def concurrent_patch():
            await asyncio.gather(
                service.update_preferences(
                    owner_id, {"release.ready": {"push": False}}
                ),
                service.update_preferences(
                    owner_id,
                    {"release.ready": {"sms": False}, "task.done": {"email": False}},
                ),
            )

        client.portal.call(concurrent_patch)
        result = client.put(
            url, headers=owner, json={"release.ready": {"email": False}}
        )
        saved = result.json()["preferences"]
        assert saved == {
            "release.ready": {
                "email": False,
                "push": False,
                "sms": False,
                "inApp": True,
            },
            "task.done": {"email": False, "push": True, "sms": True, "inApp": True},
        }
        assert not client.portal.call(
            service.is_enabled, owner_id, "release.ready", "sms"
        )
        assert client.get(url, headers=reader).json() == {"preferences": {}}


def test_event_preferences_match_typescript_for_partially_populated_rows(
    resource_database, monkeypatch
):
    node = which("node")
    if not node:
        pytest.skip("Node is required for the notification preference comparison")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/notifications-preferences/src/service.ts"
    )
    legacy = {"release.ready": {"push": False}, "billing.reminder": {"sms": True}}
    patch = {"release.ready": {"email": False}, "launch.ready": {"inApp": False}}
    oracle = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            import { registerHooks } from 'node:module';
            import { pathToFileURL } from 'node:url';
            const { legacy, patch } = JSON.parse(readFileSync(0, 'utf8'));
            globalThis.fixtureRow = { preferences: legacy };
            registerHooks({ resolve(name, context, next) {
              if (name !== '@molecule/api-database') return next(name, context);
              return next('data:text/javascript,' + encodeURIComponent(`
                export async function findOne() { return globalThis.fixtureRow; }
                export async function create(_table, row) { globalThis.fixtureRow = row; }
                export async function updateMany(_table, _where, fields) {
                  globalThis.fixtureRow = { ...globalThis.fixtureRow, ...fields };
                }
              `), context);
            }});
            const { getPreferences, updatePreferences, isEnabled } =
              await import(pathToFileURL(process.argv[1]));
            const saved = await updatePreferences('fixture', patch);
            console.log(JSON.stringify({ saved, stored: await getPreferences('fixture'),
              missing: await isEnabled('fixture', 'release.ready', 'sms'),
              disabled: await isEnabled('fixture', 'release.ready', 'push') }));
            """,
            str(source),
        ],
        input=json.dumps({"legacy": legacy, "patch": patch}),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env={},
    )
    expected = json.loads(oracle.stdout)
    bonds, _ = _bonds(resource_database)
    store = DataStore(resource_database)
    service = NotificationPreferences(store)
    with TestClient(create_app(bonds, [USER, NOTIFICATION_PREFERENCES])) as client:
        (owner_id, owner), (_, reader) = _accounts(client)
        assert client.portal is not None
        client.portal.call(
            store.create,
            "notifications_preferences",
            {"userId": owner_id, "preferences": legacy},
        )
        path = "/api/me/notification-preferences"
        updated = client.put(path, headers=owner, json=patch)
        assert updated.status_code == 200
        assert updated.json()["preferences"] == expected["saved"]
        assert (
            client.get(path, headers=owner).json()["preferences"] == expected["stored"]
        )
        assert (
            client.portal.call(service.is_enabled, owner_id, "release.ready", "sms")
            is expected["missing"]
        )
        assert (
            client.portal.call(service.is_enabled, owner_id, "release.ready", "push")
            is expected["disabled"]
        )
        assert client.get(path, headers=reader).json() == {"preferences": {}}

        async def failed_operation(*_args):
            raise RuntimeError("Private fixture diagnostic.")

        monkeypatch.setattr(
            NotificationPreferences, "get_preferences", failed_operation
        )
        monkeypatch.setattr(
            NotificationPreferences, "update_preferences", failed_operation
        )
        failed_load = client.get(path, headers=owner)
        assert failed_load.status_code == 500
        assert failed_load.json() == {
            "error": "Failed to load notification preferences",
            "errorKey": "notificationsPreferences.error.loadFailed",
        }
        failed_update = client.put(path, headers=owner, json=patch)
        assert failed_update.status_code == 500
        assert failed_update.json() == {
            "error": "Failed to update notification preferences",
            "errorKey": "notificationsPreferences.error.updateFailed",
        }
