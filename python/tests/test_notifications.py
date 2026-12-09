"""Notification inbox ownership and both preference contracts in each database."""

import asyncio
import json
import os
import secrets
import subprocess
from contextlib import asynccontextmanager
from pathlib import Path
from shutil import which
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.database_notifications import DatabaseNotificationCenter
from molecule_api.bonds.sqlite import SQLitePool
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


async def test_database_notification_center_matches_node_on_the_same_live_database(
    resource_database, tmp_path
):
    fixture = os.getenv("MOLECULE_TEST_NOTIFICATION_JS_DIR")
    node = which("node")
    repo = Path(__file__).resolve().parents[2]
    source = repo / "packages/api/bonds/notifications/database/src/provider.ts"
    if not fixture or not node or not source.is_file():
        pytest.skip("The pinned Node notification database drivers are required")
    database = resource_database
    if database.provider == "sqlite":
        connection = str(tmp_path / "notification-parity.sqlite")
        database = SQLitePool(connection)
    else:
        parts = urlsplit(database._dsn)
        query = dict(parse_qsl(parts.query))
        schema = query.pop("search_path")
        query["options"] = f"-c search_path={schema}"
        connection = urlunsplit(parts._replace(query=urlencode(query)))

    script = """
    import {readFileSync} from 'node:fs';
    import {registerHooks} from 'node:module';
    import {pathToFileURL} from 'node:url';
    const root = pathToFileURL(process.argv[2]).href;
    registerHooks({resolve(specifier, context, next) {
      if (specifier === '@molecule/api-database' || specifier.startsWith('@molecule/api-database-')) {
        return next(specifier, {...context, parentURL:root});
      }
      return next(specifier, context);
    }});
    const {provider,connection,owner,other,seed} = JSON.parse(readFileSync(0,'utf8'));
    if (provider === 'sqlite') process.env.SQLITE_PATH = connection;
    else process.env.DATABASE_URL = connection;
    const {setPool,setStore} = await import('@molecule/api-database');
    const driver = await import(`@molecule/api-database-${provider}`);
    const {createProvider} = await import(process.argv[1]);
    setPool(driver.pool);
    setStore(driver.store);
    const inbox = createProvider();
    try {
      const before = await inbox.getAll(owner);
      const foreignUpdate = await inbox.markRead(other, seed);
      const foreignDelete = await inbox.delete(other, seed);
      const ownerUpdate = await inbox.markRead(owner, seed);
      await Promise.all([
        inbox.setPreferences(owner,{email:false}),
        inbox.setPreferences(owner,{push:false}),
        inbox.setPreferences(owner,{sms:true,channels:{release:true}}),
      ]);
      const preferences = await inbox.getPreferences(owner);
      let rolledBack = false;
      try {
        await inbox.sendBulk([
          {userId:owner,notification:{type:'rollback',title:'sentinel',body:'discard'}},
          {userId:owner,notification:{type:'rollback',body:'missing title'}},
        ]);
      } catch {rolledBack = (await inbox.getAll(owner,{type:'rollback'})).total === 0;}
      await inbox.sendBulk([
        {userId:owner,notification:{type:'release',title:'created by Node',body:'visible',data:{version:2}}},
        {userId:other,notification:{type:'release',title:'other inbox',body:'private'}},
      ]);
      const page = await inbox.getAll(owner,{type:'release',read:false,limit:1,offset:0});
      console.log(JSON.stringify({
        before:{total:before.total, data:before.items[0]?.data},
        foreignUpdate,foreignDelete,ownerUpdate,preferences,rolledBack,
        page:{total:page.total,title:page.items[0]?.title},
      }));
    } finally {
      await driver.closeDefaultPool();
    }
    """
    try:
        await database.migrate([(repo / "python/src/molecule_api/schemas/notifications.sql").read_text()])
        inbox = DatabaseNotificationCenter(database)
        owner, other = str(uuid4()), str(uuid4())
        seed = await inbox.send(owner, {
            "type": "welcome", "title": "created by Python", "body": "seed", "data": {"version": 1},
        })
        payload = {"provider": database.provider, "connection": connection,
                   "owner": owner, "other": other, "seed": seed["id"]}
        process = await asyncio.create_subprocess_exec(
            node, "--input-type=module", "-e", script, source.as_uri(),
            str(Path(fixture).resolve() / "package.json"),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={"PATH": os.environ.get("PATH", os.defpath)},
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(json.dumps(payload).encode()), 20)
        except TimeoutError:
            if process.returncode is None:
                process.kill()
                await process.wait()
            pytest.fail("The isolated Node database notification fixture timed out", pytrace=False)
        if process.returncode != 0:
            pytest.fail("The isolated Node database notification fixture failed", pytrace=False)
        observed = json.loads(output.splitlines()[-1])
        assert observed == {
            "before": {"total": 1, "data": {"version": 1}},
            "foreignUpdate": False, "foreignDelete": False, "ownerUpdate": True,
            "preferences": {"email": False, "push": False, "sms": True, "channels": {"release": True}},
            "rolledBack": True, "page": {"total": 1, "title": "created by Node"},
        }
        assert await inbox.get_preferences(owner) == observed["preferences"]
        result = await inbox.get_all(owner, {"type": "release", "read": False, "limit": 1})
        assert result["total"] == 1 and result["items"][0]["data"] == {"version": 2}
        assert await inbox.get_unread_count(owner) == await inbox.get_unread_count(other) == 1
        assert (await inbox.get_all(owner, {"type": "rollback"}))["total"] == 0
    finally:
        await database.close()


async def test_notification_writes_allow_a_database_without_interactive_transactions():
    class NonInteractiveDatabase(SQLitePool):
        transactions_supported = True

        @asynccontextmanager
        async def transaction(self):
            if not self.transactions_supported:
                raise NotImplementedError("Interactive transactions are unavailable")
            async with super().transaction() as lease:
                yield lease

    database = NonInteractiveDatabase(":memory:")
    schema = Path(__file__).resolve().parents[1] / "src/molecule_api/schemas/notifications.sql"
    owner = str(uuid4())
    inbox = DatabaseNotificationCenter(database)
    try:
        await database.migrate([schema.read_text()])
        database.transactions_supported = False
        [message] = await inbox.send_bulk([
            {"userId": owner, "notification": {"type": "notice", "title": "Queued", "body": "one"}},
        ])
        assert message["userId"] == owner
        assert await inbox.get_unread_count(owner) == 1
        await inbox.set_preferences(owner, {"email": False})
        await inbox.set_preferences(owner, {"push": False})
        assert await inbox.get_preferences(owner) == {
            "email": False, "push": False, "sms": False, "channels": {},
        }
    finally:
        await database.close()
