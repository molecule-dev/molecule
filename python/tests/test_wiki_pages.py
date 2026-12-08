"""Wiki route authorization, legacy-safe hierarchy, and index updates."""

import asyncio
import json
import os
import secrets
import shutil
from importlib.resources import files
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.sqlite_search import SQLiteSearch
from molecule_api.database import DataStore
from molecule_api.http import ApiError
from molecule_api.resources.wiki_pages import (
    PageCreate,
    PagePatch,
    PageServicePatch,
    WikiPages,
)
from molecule_api.search import Search
from molecule_api.server import USER, WIKI_PAGE, create_app


_NODE_WIKI = """
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import express from 'express';
import { setPool, setStore } from '@molecule/api-database';
import { createWikiPageRouter } from './dist/index.js';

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
  if (req.headers['x-fixture-user']) res.locals.session = { userId: req.headers['x-fixture-user'] };
  next();
});
app.use('/pages', createWikiPageRouter());
app.use((_error, _req, res, _next) => res.status(500).json({ error: 'Wiki fixture failed' }));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}/pages`;
async function request(path, { method, body, user = fixture.owner } = {}) {
  const response = await fetch(origin + path, {
    method, headers: { 'x-fixture-user': user, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return [response.status, response.status === 204 ? null : await response.json()];
}
try {
  let results;
  if (fixture.phase === 'create') {
    const data = {
      space_id: fixture.space, parent_id: fixture.root, title: 'Typed Child',
      body: 'Created from TypeScript', position: -3, is_published: true,
    };
    const [createdStatus, created] = await request('', { method: 'POST', body: data });
    if (createdStatus !== 201) throw new Error(`Create returned HTTP ${createdStatus}`);
    results = {
      created,
      private: (await request(`/${fixture.root}`, { user: fixture.visitor }))[0],
      unauthenticated: (await request(`/${fixture.root}`, { user: '' }))[0],
      duplicate: await request('', { method: 'POST', body: data }),
      invalidParent: await request('', {
        method: 'POST', body: { ...data, title: 'Rejected Parent', parent_id: fixture.visitor },
      }),
      outOfRange: (await request('', { method: 'POST', body: { ...data, position: 2 ** 31 } }))[0],
      breadcrumbs: (await request(`/${created.id}/breadcrumbs`))[1],
      published: (await request(`?space_id=${fixture.space}&is_published=false`))[1],
      root: (await request(`/${fixture.root}`))[1],
    };
  } else {
    const [slugStatus, lookup] = await request(`/by-slug/${fixture.space}/updated`);
    results = {
      slugStatus, lookup,
      rejectedDelete: (await request(`/${fixture.root}`, { method: 'DELETE', user: fixture.visitor }))[0],
      deleted: (await request(`/${fixture.root}`, { method: 'DELETE' }))[0],
      pages: (await request(`?space_id=${fixture.space}`))[1],
    };
  }
  process.stdout.write(JSON.stringify(results) + '\\n');
} finally {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await pool.end();
}
"""


def _bonds(database):
    bonds = BondRegistry()
    key = secrets.token_hex(32)
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_wiki_pages_share_a_live_database_with_the_original_router(
    resource_database, tmp_path
):
    node = shutil.which("node")
    fixture_root = os.getenv("MOLECULE_TEST_WIKI_PAGE_JS_DIR")
    if not node or not fixture_root:
        pytest.skip("The compiled TypeScript wiki fixture is required")
    assert Path(fixture_root, "dist", "index.js").is_file()
    server_env = {"PATH": os.environ.get("PATH", os.defpath), "TZ": "UTC"}
    payload = {}
    if resource_database.provider == "sqlite":
        database_path = tmp_path / "wiki.sqlite"
        database = SQLitePool(str(database_path))
        payload["sqlite"] = str(database_path)
    else:
        database = resource_database
        url = urlsplit(database._dsn)
        options = dict(parse_qsl(url.query))
        schema = options.pop("search_path")
        options["options"] = f"-c search_path={schema}"
        server_env["DATABASE_URL"] = urlunsplit(url._replace(query=urlencode(options)))

    async def original(phase):
        process = await asyncio.create_subprocess_exec(
            node,
            "--input-type=module",
            "--eval",
            _NODE_WIKI,
            cwd=fixture_root,
            env=server_env,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, _ = await asyncio.wait_for(
            process.communicate(json.dumps({**payload, "phase": phase}).encode()), 25
        )
        assert process.returncode == 0, "The original wiki router did not complete"
        return json.loads(output.splitlines()[-1])

    bonds = _bonds(database)
    app = create_app(bonds, [USER, WIKI_PAGE])
    wiki = bonds.require("wiki-page", as_type=WikiPages)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.example.test"
        ) as client,
    ):
        account = await client.post(
            "/api/users", json={"username": "shared-wiki", "password": "valid-password"}
        )
        owner = account.json()["props"]["id"]
        headers = {"Authorization": account.headers["authorization"]}
        space = await wiki.store.create(
            "wiki_spaces",
            {"id": str(uuid4()), "owner_id": owner, "name": "Shared", "slug": "shared"},
        )
        root = await client.post(
            "/api/pages",
            headers=headers,
            json={"space_id": space["id"], "title": "Café Root"},
        )
        assert root.status_code == 201
        payload.update(
            owner=owner, visitor=str(uuid4()), space=space["id"], root=root.json()["id"]
        )
        result = await original("create")
        assert [
            result[name] for name in ("private", "unauthenticated", "outOfRange")
        ] == [404, 401, 400]
        for name, status, key, fields in (
            ("duplicate", 409, "pageSlugConflict", {}),
            (
                "invalidParent",
                400,
                "invalidPageParent",
                {"parent_id": payload["visitor"], "title": "Rejected Parent"},
            ),
        ):
            rejected = await client.post(
                "/api/pages",
                headers=headers,
                json={"space_id": space["id"], "title": "Typed Child", **fields},
            )
            assert rejected.status_code == status
            assert rejected.json()["errorKey"] == f"resource.error.{key}"
            assert [rejected.status_code, rejected.json()] == result[name]
        assert result["root"]["slug"] == "cafe-root"
        child_id = result["created"]["id"]
        assert [page["id"] for page in result["published"]] == [child_id]
        route = f"/api/pages/{child_id}"
        trail = await client.get(route + "/breadcrumbs", headers=headers)
        assert trail.json() == result["breadcrumbs"]
        native = await client.put(
            route, headers=headers, json={"slug": "updated", "position": 4.0}
        )
        assert native.status_code == 200 and native.json()["position"] == 4
        result = await original("delete")
        assert [result[name] for name in ("slugStatus", "rejectedDelete", "deleted")] == [
            200, 404, 204,
        ]
        assert result["lookup"]["id"] == child_id and result["lookup"]["position"] == 4
        assert result["pages"] == []
        assert (await client.get(route, headers=headers)).status_code == 404


async def test_wiki_trusted_service_operations_accept_page_identifiers(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [WIKI_PAGE])
    wiki = bonds.require("wiki-page", as_type=WikiPages)
    owner = str(uuid4())
    async with app.router.lifespan_context(app):
        first, second = [
            await wiki.store.create(
                "wiki_spaces",
                {"id": str(uuid4()), "owner_id": owner, "name": slug, "slug": slug},
            )
            for slug in ("first", "second")
        ]
        page = await wiki.create(PageCreate(space_id=first["id"], title="Moved page"))
        parent = await wiki.create(PageCreate(space_id=second["id"], title="Destination"))
        moved = await wiki.update(
            page["id"], PageServicePatch(space_id=second["id"], parent_id=parent["id"])
        )
        assert moved is not None and moved["space_id"] == second["id"]
        assert [entry["id"] for entry in await wiki.breadcrumbs(page["id"])] == [
            parent["id"], page["id"],
        ]
        assert await wiki.count(first["id"]) == 0
        assert await wiki.delete(parent["id"])
        assert await wiki.delete(parent["id"])
        assert await wiki.update(page["id"], PagePatch(title="Missing")) is None
        assert await wiki.breadcrumbs(page["id"]) == []


def test_wiki_pages_routes_and_visibility(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [USER, WIKI_PAGE])
    wiki = bonds.require("wiki-page", as_type=WikiPages)
    with TestClient(app) as client:

        def account(name):
            created = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert created.status_code == 201
            return created.json()["props"]["id"], {
                "Authorization": created.headers["authorization"]
            }

        owner, authorized = account("wiki-owner")
        _, visitor = account("wiki-visitor")
        client.cookies.clear()

        async def seed_spaces():
            return [
                await wiki.store.create(
                    "wiki_spaces",
                    {
                        "id": str(uuid4()),
                        "owner_id": owner,
                        "name": title,
                        "slug": title.lower(),
                        "is_public": public,
                    },
                )
                for (title, public) in (("Private", False), ("Public", True))
            ]

        privately, publicly = client.portal.call(seed_spaces)
        base = "/api/pages"
        assert client.get(base).status_code == 401
        assert client.get(base, headers=authorized).status_code == 400
        assert (
            client.get(
                base, headers=visitor, params={"space_id": privately["id"]}
            ).status_code
            == 404
        )
        assert (
            client.get(
                base, headers=visitor, params={"space_id": publicly["id"]}
            ).json()
            == []
        )
        made = client.post(
            base,
            headers=authorized,
            json={
                "space_id": privately["id"],
                "title": "Démo Wiki",
                "body": "Private text",
            },
        )
        assert made.status_code == 201
        root = made.json()
        assert root["slug"] == "demo-wiki" and root["is_published"] is False
        assert client.get(base + "/" + root["id"], headers=visitor).status_code == 404
        assert (
            client.post(
                base,
                headers=visitor,
                json={
                    "space_id": publicly["id"],
                    "title": "No writes",
                },
            ).status_code
            == 404
        )
        assert (
            client.post(
                base,
                headers=authorized,
                json={
                    "space_id": publicly["id"],
                    "parent_id": root["id"],
                    "title": "Cross-space",
                },
            ).status_code
            == 400
        )
        child = client.post(
            base,
            headers=authorized,
            json={
                "space_id": privately["id"],
                "title": "Child",
                "position": -2,
                "parent_id": root["id"],
                "is_published": True,
            },
        ).json()
        view = base + "/" + child["id"]
        assert client.get(view, headers=authorized).json()["parent_id"] == root["id"]
        slug_url = f"{base}/by-slug/{privately['id']}/child"
        assert client.get(slug_url, headers=authorized).json()["id"] == child["id"]
        assert client.get(slug_url, headers=visitor).status_code == 404
        trail = client.get(view + "/breadcrumbs", headers=authorized).json()
        assert [crumb["title"] for crumb in trail] == ["Démo Wiki", "Child"]
        pages = client.get(
            base,
            headers=authorized,
            params={
                "space_id": privately["id"],
                "is_published": "1",
            },
        ).json()
        assert [page["id"] for page in pages] == [child["id"]]
        assert (
            client.put(view, headers=authorized, json={"slug": "demo-wiki"}).status_code
            == 409
        )
        assert (
            client.put(view, headers=authorized, json={"slug": "updated"}).json()[
                "slug"
            ]
            == "updated"
        )
        assert (
            client.put(
                base + "/" + root["id"],
                headers=authorized,
                json={
                    "parent_id": child["id"],
                },
            ).status_code
            == 400
        )
        assert client.delete(view, headers=visitor).status_code == 404
        assert (
            client.delete(base + "/" + root["id"], headers=authorized).status_code
            == 204
        )
        assert client.get(view, headers=authorized).status_code == 404


async def test_wiki_serializes_parent_changes_and_updates_search(resource_database):
    bonds = _bonds(resource_database)
    if resource_database.provider == "sqlite":
        provider = SQLiteSearch(resource_database)
    else:
        from molecule_api.bonds.postgresql_search import PostgreSQLSearch

        provider = PostgreSQLSearch(resource_database)
    bonds.bond("search", provider)
    app = create_app(bonds, [WIKI_PAGE])
    wiki = bonds.require("wiki-page", as_type=WikiPages)
    owner = str(uuid4())
    async with app.router.lifespan_context(app):
        space = await wiki.store.create(
            "wiki_spaces",
            {
                "id": str(uuid4()),
                "owner_id": owner,
                "name": "Documents",
                "slug": "documents",
            },
        )
        space_id = space["id"]
        left, right = await asyncio.gather(
            wiki.create(
                PageCreate(space_id=space_id, title="Left", body="Unique paragraph"),
                owner,
            ),
            wiki.create(PageCreate(space_id=space_id, title="Right"), owner),
        )
        first = await provider.get_document("wiki_pages", left["id"])
        assert first and first["title"] == "Left"
        changes = await asyncio.gather(
            wiki.update(left, PagePatch(parent_id=right["id"]), owner),
            wiki.update(right, PagePatch(parent_id=left["id"]), owner),
            return_exceptions=True,
        )
        assert sum(isinstance(result, ApiError) for result in changes) == 1
        assert await wiki.count(space_id) == 2
        pages = await wiki.list_pages(space_id)
        root = next(page for page in pages if page["parent_id"] is None)
        await wiki.delete(root, owner)
        assert await wiki.count(space_id) == 0
        assert await provider.get_document("wiki_pages", left["id"]) is None
        assert await provider.get_document("wiki_pages", right["id"]) is None


async def test_deleting_legacy_parent_preserves_the_other_spaces_page(
    resource_database,
):
    schema = files("molecule_api").joinpath("schemas", "wiki_pages.sql").read_text()
    legacy_schema = schema.replace(
        'FOREIGN KEY ("space_id", "parent_id") REFERENCES "wiki_pages" ("space_id", "id")',
        'FOREIGN KEY ("parent_id") REFERENCES "wiki_pages" ("id")',
    )
    assert schema != legacy_schema
    await resource_database.open()
    try:
        await resource_database.migrate([legacy_schema])
        store = DataStore(resource_database)
        service = WikiPages(store, Search(BondRegistry()))
        owner, other = str(uuid4()), str(uuid4())
        first, second = str(uuid4()), str(uuid4())
        for identifier, user, name in (
            (first, owner, "owner"),
            (second, other, "other"),
        ):
            await store.create(
                "wiki_spaces",
                {"id": identifier, "owner_id": user, "name": name, "slug": name},
            )
        parent = await service.create(PageCreate(space_id=first, title="Parent"), owner)
        legacy_child = await store.create(
            "wiki_pages",
            {
                "space_id": second,
                "parent_id": parent["id"],
                "slug": "child",
                "title": "Child",
            },
        )
        await service.delete(parent, owner)
        assert await service.get(parent["id"]) is None
        preserved = await service.get(legacy_child["id"])
        assert (
            preserved
            and preserved["space_id"] == second
            and preserved["parent_id"] is None
        )
    finally:
        await resource_database.close()
