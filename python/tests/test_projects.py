"""Verify project CRUD, scope checks, and concurrent partial JSON updates."""

import asyncio
import json
import secrets
import subprocess
from importlib.resources import files
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.database import DataStore
from molecule_api.default_bonds import NoopAnalytics
from molecule_api.resources.projects import ProjectCreate, Projects, ProjectUpdate
from molecule_api.server import PROJECT, USER, create_app


def test_project_crud_and_concurrent_configuration_updates(
    resource_database, monkeypatch
):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    events = []

    class CaptureAnalytics(NoopAnalytics):
        async def track(self, event):
            events.append(event)

    bonds.bond("analytics", CaptureAnalytics())
    app = create_app(bonds, [USER, PROJECT])
    with TestClient(app) as client:
        accounts = []
        for username in ("project-owner", "project-other"):
            result = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert result.status_code == 201
            accounts.append(result)
        owner_id = accounts[0].json()["user"]["id"]
        owner, other = (
            {"Authorization": account.headers["authorization"]} for account in accounts
        )
        client.cookies.clear()
        url = "/api/projects"
        assert client.get(url).json()["errorKey"] == "user.error.unauthorized"
        assert (
            client.post(url, headers=owner, json={}).json()["errorKey"]
            == "project.error.nameAndTypeRequired"
        )
        assert (
            client.post(
                url, headers=owner, json={"name": "Demo", "projectType": "unsupported"}
            ).json()["errorKey"]
            == "project.error.invalidType"
        )

        payload = {
            "name": "Example Demo",
            "projectType": "full-stack",
            "framework": "react",
            "packages": ["@molecule/api-resource-user"],
            "productionRegion": "sjc",
        }
        created = client.post(url, headers=owner, json={**payload, "template": "blank"})
        assert created.status_code == 201
        initial = created.json()
        assert initial["slug"] == "example-demo"
        assert all(initial[name] == value for name, value in payload.items())
        assert initial["settings"] == initial["envVars"] == {}
        assert initial["sandboxStatus"] == "stopped"
        assert events == [
            {
                "name": "project.created",
                "userId": owner_id,
                "properties": {
                    "projectType": "full-stack",
                    "framework": "react",
                    "template": "blank",
                    "packages": "@molecule/api-resource-user",
                },
            }
        ]
        project_id = initial["id"]
        detail = f"{url}/{project_id}"
        assert client.get(detail, headers=owner).json() == initial
        assert client.get(url, headers=other).json() == []
        assert client.get(f"{url}/malformed").status_code == 401
        for path in (detail, f"{url}/{uuid4()}", f"{url}/malformed"):
            assert client.get(path, headers=other).json() == {
                "error": "Access denied",
                "errorKey": "project.error.forbidden",
            }
        assert (
            client.patch(detail, headers=other, json={"name": "Unknown"}).status_code
            == 403
        )
        assert client.delete(detail, headers=other).status_code == 403

        assert (
            client.patch(
                detail,
                headers=owner,
                json={
                    "settings": {"theme": "light"},
                    "envVars": {"REGION": "eu"},
                    "packages": [],
                    "brandingSpec": {"source": "user"},
                    "templateSlug": "blank",
                    "sandboxId": "placeholder",
                    "sandboxStatus": "running",
                },
            ).status_code
            == 200
        )

        async def edit_concurrently():
            projects = bonds.require("project", as_type=Projects)
            await asyncio.gather(
                projects.update(
                    owner_id, project_id, ProjectUpdate(settings={"model": "default"})
                ),
                projects.update(
                    owner_id,
                    project_id,
                    ProjectUpdate(
                        settings={"mode": "review"}, envVars={"LOCALE": "en"}
                    ),
                ),
            )
            return await asyncio.gather(
                *(projects.create(owner_id, ProjectCreate(**payload)) for _ in range(3))
            )

        assert client.portal is not None
        siblings = client.portal.call(edit_concurrently)
        assert {row["slug"] for row in siblings} == {
            "example-demo-2",
            "example-demo-3",
            "example-demo-4",
        }
        stored = client.get(detail, headers=owner).json()
        assert stored["settings"] == {
            "theme": "light",
            "model": "default",
            "mode": "review",
        }
        assert stored["envVars"] == {"REGION": "eu", "LOCALE": "en"}
        assert stored["templateSlug"] == "blank" and stored["brandingSpec"] == {
            "source": "user"
        }
        assert stored["packages"] == [] and stored["sandboxStatus"] == "running"
        revised = client.patch(
            detail,
            headers=owner,
            json={"framework": None, "sandboxId": None, "brandingSpec": None},
        ).json()
        assert (
            revised["framework"]
            is revised["sandboxId"]
            is revised["brandingSpec"]
            is None
        )
        assert len(client.get(url, headers=owner).json()) == 4
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(detail, headers=owner).status_code == 403
        assert events[-1] == {
            "name": "project.deleted",
            "userId": owner_id,
            "properties": {"projectId": project_id},
        }

        async def unavailable(*_args, **_kwargs):
            raise RuntimeError("Private fixture diagnostic.")

        with monkeypatch.context() as patch:
            patch.setattr(Projects, "get", unavailable)
            denied = client.get(f"{url}/{siblings[0]['id']}", headers=owner)
            assert denied.status_code == 403
            assert denied.json()["errorKey"] == "project.error.forbidden"
        with monkeypatch.context() as patch:
            patch.setattr(Projects, "list_projects", unavailable)
            failed = client.get(url, headers=owner)
            assert failed.status_code == 500
            assert failed.json() == {
                "error": "Failed to list projects",
                "errorKey": "project.error.listFailed",
            }


async def test_project_region_migration_preserves_existing_rows(tmp_path):
    database = SQLitePool(str(tmp_path / "legacy-projects.sqlite3"))
    await database.open()
    schemas = files("molecule_api").joinpath("schemas")
    try:
        await database.migrate(
            [
                schemas.joinpath(name).read_text(encoding="utf-8")
                for name in ("users.sql", "projects.sql")
            ]
        )
        store = DataStore(database)
        owner = await store.create(
            "users", {"id": str(uuid4()), "username": "legacy-owner"}
        )
        project = await store.create(
            "projects",
            {
                "userId": owner["id"],
                "name": "Original project",
                "slug": "original-project",
            },
        )
    finally:
        await database.close()

    bonds = BondRegistry()
    bonds.bond("database", database)
    key = secrets.token_hex(32)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    app = create_app(bonds, [PROJECT])
    async with app.router.lifespan_context(app):
        projects = bonds.require("project", as_type=Projects)
        preserved = await projects.get(owner["id"], project["id"])
        assert preserved["name"] == "Original project"
        assert "productionRegion" not in preserved
        new = await projects.create(
            owner["id"],
            ProjectCreate(name="Regional", projectType="api", productionRegion="sjc"),
        )
        assert new["productionRegion"] == "sjc"
    async with app.router.lifespan_context(app):
        assert (await projects.get(owner["id"], new["id"]))["productionRegion"] == "sjc"



def test_project_routes_match_original_handlers(resource_database):
    created_payload = {
        "name": "Cross-runtime project",
        "projectType": "api",
        "framework": "fastapi",
        "packages": ["@molecule/api-resource-user"],
        "template": "blank",
        "productionRegion": "sjc",
    }
    patches = [
        {"settings": {"theme": "system"}, "envVars": {"REGION": "eu"}},
        {
            "settings": {"mode": "preview"},
            "packages": [],
            "templateSlug": "guide",
            "brandingSpec": {"source": "user"},
            "sandboxStatus": "running",
        },
        {"framework": None, "brandingSpec": None},
    ]
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    events = []

    class Events(NoopAnalytics):
        async def track(self, event):
            events.append(event)

    bonds.bond("analytics", Events())
    app = create_app(bonds, [USER, PROJECT])
    with TestClient(app) as client:
        users = [
            client.post("/api/users", json={"username": role, "password": "fixture-password"})
            for role in ("parity-owner", "parity-other")
        ]
        assert [response.status_code for response in users] == [201, 201]
        owner, other = [response.json()["user"]["id"] for response in users]
        authorization = {
            user: {"Authorization": response.headers["authorization"]}
            for user, response in zip((owner, other), users, strict=True)
        }
        client.cookies.clear()

        def request(method, suffix="", actor=None, body=None):
            options = {"headers": authorization.get(actor, {})}
            if body is not None:
                options["json"] = body
            response = client.request(method, "/api/projects" + suffix, **options)
            return [response.status_code, response.json() if response.content else None]

        transcript = [
            request("GET"),
            request("POST", actor=owner, body={}),
            request("POST", actor=owner, body={**created_payload, "projectType": "bad"}),
            request("POST", actor=owner, body=created_payload),
        ]
        assert transcript[-1][0] == 201
        project_id = transcript[-1][1]["id"]
        detail = "/" + project_id
        transcript.extend(
            [
                request("GET", detail, owner),
                request("GET", detail, other),
                request("GET", "/missing", other),
                request("GET", actor=other),
                *(request("PATCH", detail, owner, patch) for patch in patches),
                request("GET", actor=owner),
                request("DELETE", detail, other),
                request("DELETE", detail, owner),
                request("GET", detail, owner),
                request("GET", actor=owner),
            ]
        )
        assert len(events) == 2

    script = """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        import { pathToFileURL } from 'node:url';
        const { owner, other, projectId, payload, patches } = JSON.parse(readFileSync(0, 'utf8'));
        const root = pathToFileURL(process.cwd() + '/');
        const packages = {
          '@molecule/api-bond': 'infrastructure/bond',
          '@molecule/api-database': 'core/database',
          '@molecule/api-i18n': 'core/i18n',
          '@molecule/api-logger': 'core/logger',
          '@molecule/api-slug': 'utilities/slug',
        };
        registerHooks({
          resolve(name, context, next) {
            if (Object.hasOwn(packages, name)) {
              return next(new URL('packages/api/' + packages[name] + '/src/index.ts', root).href, context);
            }
            if (name.startsWith('.') && name.endsWith('.js') &&
                context.parentURL?.startsWith(root.href)) return next(name.slice(0, -3) + '.ts', context);
            return next(name, context);
          },
        });
        const { setStore } = await import('@molecule/api-database');
        const { setLogger } = await import('@molecule/api-logger');
        const { bond } = await import('@molecule/api-bond');
        const { routes } = await import('./packages/api/resources/project/src/routes.ts');
        const handlers = await import('./packages/api/resources/project/src/handlers/index.ts');
        const { authUser } = await import('./packages/api/resources/project/src/authorizers/authUser.ts');
        const rows = new Map();
        const events = [];
        const find = (filters) => Array.from(rows.values()).filter(
          (row) => filters.every(({field, value}) => row[field] === value),
        );
        const decode = (data) => {
          const row = {...data};
          for (const field of ['packages', 'settings', 'envVars', 'brandingSpec']) {
            if (typeof row[field] === 'string') row[field] = JSON.parse(row[field]);
          }
          return row;
        };
        setStore({
          async findOne(_table, filters) { return find(filters)[0] ?? null; },
          async findMany(_table, options) { return find(options.where); },
          async create(_table, data) {
            const row = decode({id: projectId, templateSlug: null, brandingSpec: null,
                                sandboxId: null, lastActiveAt: null, ...data});
            rows.set(projectId, row);
            return {data: row, affected: 1};
          },
          async updateById(_table, id, changes) {
            const row = {...rows.get(id), ...decode(changes)};
            rows.set(id, row);
            return {data: row, affected: 1};
          },
          async deleteById(_table, id) { return {affected: Number(rows.delete(id))}; },
        });
        setLogger({debug() {}, info() {}, warn() {}, error() {}});
        bond('analytics', {async track(event) { events.push(event); }});
        async function request(method, actor, id, body) {
          const path = id === undefined ? '/projects' : '/projects/:id';
          const route = routes.find((item) => item.method === method && item.path === path);
          const req = {params: {id}, body};
          let status = 200;
          let data = null;
          const res = {
            locals: {session: actor ? {userId: actor} : undefined},
            status(value) { status = value; return this; },
            json(value) { data = value; return this; },
            end() { return this; },
          };
          let authorized = !route.middlewares.includes('authUser');
          if (!authorized) await authUser(req, res, () => { authorized = true; });
          if (authorized) await handlers[route.handler](req, res);
          return [status, data];
        }
        const transcript = [
          await request('get'),
          await request('post', owner, undefined, {}),
          await request('post', owner, undefined, {...payload, projectType: 'bad'}),
          await request('post', owner, undefined, payload),
          await request('get', owner, projectId),
          await request('get', other, projectId),
          await request('get', other, 'missing'),
          await request('get', other),
        ];
        for (const patch of patches) transcript.push(await request('patch', owner, projectId, patch));
        transcript.push(
          await request('get', owner),
          await request('delete', other, projectId),
          await request('delete', owner, projectId),
          await request('get', owner, projectId),
          await request('get', owner),
        );
        console.log(JSON.stringify({transcript, events}));
    """
    run = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=Path(__file__).resolve().parents[2],
        input=json.dumps({
            "owner": owner, "other": other, "projectId": project_id,
            "payload": created_payload, "patches": patches,
        }),
        capture_output=True,
        text=True,
        check=True,
        timeout=20,
    )
    reference = json.loads(run.stdout)

    def comparable(status, body):
        if status >= 400:
            return [status, body["errorKey"]]
        rows = body if isinstance(body, list) else [] if body is None else [body]
        for row in rows:
            row.pop("createdAt", None)
            row.pop("updatedAt", None)
        return [status, body]

    assert len(transcript) == len(reference["transcript"]) == 16
    assert [comparable(*row) for row in transcript] == [
        comparable(*row) for row in reference["transcript"]
    ]
    assert events == reference["events"]
