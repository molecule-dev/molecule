"""Mock fixture routing and state behavior over real loopback HTTP."""

import asyncio
import json
import os
import sys
from pathlib import Path

import pytest
from httpx import AsyncClient
from molecule_api.mock_server import (
    ResponseState,
    build_fixture_set,
    build_mock_fixture_set,
    compile_fixture_routes,
    compile_route_path,
    create_mock_server,
    get_app_data_pool,
    match_fixture_route,
    parse_state,
    serialize_fixture_set,
)
from molecule_api.mock_server_generation import (
    apply_semantic_rules,
    create_seeded_random,
    generate_records,
    seed_from_path,
)
from molecule_api.mock_server_scanner import scan_handlers


def test_mock_paths_compile_and_invalid_fixture_names_the_source(tmp_path: Path):
    pattern, names = compile_route_path("/api/files{/*path}")
    assert names == ("path",)
    assert pattern.fullmatch("/API/FILES")
    assert pattern.fullmatch("/api/files/team/avatar.png/")
    assert not pattern.fullmatch("/api/files-other")
    assert parse_state("  ERROR ") == ResponseState("error", status_code=500)
    assert parse_state("typo") == ResponseState()
    with pytest.raises(ValueError, match="No fixture data"):
        build_mock_fixture_set("demo", tmp_path)
    (tmp_path / "bad.json").write_text("{]", encoding="utf-8")
    with pytest.raises(ValueError, match=r"Invalid JSON in fixture file .*bad\.json"):
        build_mock_fixture_set("demo", tmp_path)


async def test_mock_fixture_server_state_precedence_and_wire_shapes(tmp_path: Path):
    user = {"id": "person", "name": "Visible user"}
    files = {
        "users": [user],
        "reports": {"summary": {"total": 1}, "users/me": {"id": "current"}},
        "admin": {"people": [user]},
        "cart": [{"quantity": 2, "product": {"price": 1000}}],
    }
    for name, value in files.items():
        (tmp_path / f"{name}.json").write_text(json.dumps(value), encoding="utf-8")
    fixture_set = build_mock_fixture_set("demo", tmp_path)
    server = await create_mock_server(
        "demo", custom_fixtures=fixture_set, port=0, logging=False
    )
    try:
        assert server.host == "127.0.0.1" and server.port > 0
        assert server.get_fixtures() == fixture_set
        async with AsyncClient(base_url=f"http://127.0.0.1:{server.port}") as client:
            health = (await client.get("/health")).json()
            assert health == {
                "status": "ok",
                "appType": "demo",
                "endpoints": len(fixture_set["endpoints"]),
            }
            assert (await client.get("/api/users")).json() == [user]
            assert (await client.get("/api/users/me")).json() == {"id": "current"}
            assert (await client.get("/api/reports/summary")).json() == {"total": 1}
            assert (await client.patch("/api/admin/people/person")).json() == user
            assert (await client.post("/api/users")).status_code == 201
            assert (await client.delete("/api/users/person")).status_code == 204
            assert (await client.get("/api/cart")).json()["total"] == 2660
            assert (await client.post("/api/cart/promo")).json()["discount"] == 200

            server.set_default_state("empty")
            assert (await client.get("/api/users")).json() == []
            invalid = await client.get("/api/users?_state=eror")
            assert (
                invalid.headers["X-Mock-Invalid-State"] == "eror"
                and invalid.json() == []
            )
            missing = await client.get("/api/missing?_state=unauthorized")
            assert (
                missing.status_code == 401
                and missing.headers["X-Mock-Unmatched"] == "true"
            )
            override = await client.get("/api/users?_state=error&_status=503")
            assert override.status_code == 503 and override.json() == {
                "error": "Internal server error"
            }
            server.set_state("GET /users", ResponseState("success"))
            assert (await client.get("/api/users?_state=error")).json() == [user]
            server.clear_state("GET /users")
            assert (
                await client.get("/api/users", headers={"X-Mock-State": "unauthorized"})
            ).status_code == 401
            preflight = await client.options("/api/users")
            assert (
                preflight.status_code == 204
                and preflight.headers["Access-Control-Allow-Origin"] == "*"
            )
    finally:
        await server.close()


async def test_mock_server_cli_resolves_workspace_fixtures_and_stops(tmp_path):
    workspace = tmp_path / "workspace"
    fixtures = workspace / "mlcl/templates/apps/demo/api/fixtures"
    fixtures.mkdir(parents=True)
    (fixtures / "widgets.json").write_text('[{"id":"example"}]', encoding="utf-8")
    handlers = fixtures.parent / "src" / "handlers"
    handlers.mkdir(parents=True)
    (handlers / "widgets.ts").write_text(
        "router.get('/', async () => { res.json({data: rows, total: rows.length}) })",
        encoding="utf-8",
    )
    working = workspace / "molecule/python"
    working.mkdir(parents=True)
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "molecule_api.mock_server_cli",
        "--app",
        "demo",
        "--port",
        "0",
        "--state",
        "empty",
        cwd=working,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        assert process.stdout is not None
        started = await asyncio.wait_for(process.stdout.readline(), 10)
        prefix = b"Mock API server running at "
        assert started.startswith(prefix)
        address = started[len(prefix) :].strip().decode()
        assert address.startswith("http://127.0.0.1:")
        async with AsyncClient(base_url=address) as client:
            assert (await client.get("/health")).json()["appType"] == "demo"
            assert (await client.get("/api/widgets")).json() == {"data": [], "total": 0}
            response = await client.get("/api/widgets", params={"_state": "success"})
            assert response.json() == {"data": [{"id": "example"}], "total": 1}
    finally:
        if process.returncode is None:
            process.terminate()
        await asyncio.wait_for(process.communicate(), 5)
    assert process.returncode == 0


async def test_original_and_python_mock_fixture_and_http_contract(
    tmp_path, run_original_provider
):
    fixture_deps = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
    if not fixture_deps:
        pytest.skip("The pinned original mock server dependencies are unavailable")
    fixtures = {
        "admin": {"people": [{"id": "admin"}], "counts": {"active": 2}},
        "cart": [{"quantity": 2, "product": {"price": 1000}}],
        "reports": {"summary": {"total": 1}, "users/me": {"id": "current"}},
        "storefront": {"categories": ["tops"]},
        "users": [{"id": "person", "name": "Visible user"}],
        "widgets": [],
    }
    for name, value in fixtures.items():
        (tmp_path / f"{name}.json").write_text(json.dumps(value), encoding="utf-8")
    handlers = tmp_path / "handlers"
    handlers.mkdir()
    (handlers / "index.ts").write_text(
        "router.use('/widgets', widgets)\nrouter.use('/analytics', analytics)",
        encoding="utf-8",
    )
    (handlers / "widgets.ts").write_text(
        """
        const body = z.object({
          name: z.string().min(2).max(8),
          amount: z.number().int().positive().max(99).optional(),
          done: z.boolean().default(false),
          mode: z.enum(['draft', 'ready']).nullable(),
          names: z.array(z.string()),
        })
        router.get('/', async (req, res) => {
          res.json({ data: await findMany(), total: 0 })
        })
        router.patch('/:widgetId', validateBody(body), async (req, res) => {
          getUserId(res); res.json({ name: req.body.name })
        })
        """,
        encoding="utf-8",
    )
    (handlers / "analytics.ts").write_text(
        """
        router.get('/summary', async (req, res) => {
          res.json({ error: 'ignore' })
          res.json({ name, id, recentActivity, trend, totalViews, updatedAt,
            notes, title, featured, enabled, url, currency, tags,
            label: format('text },(', {nested: 'v'}), ...other })
        })
        router.get('/series', async (req, res) => {
          res.json({ data: values, total: 0, nextCursor: 'none' })
        })
        router.post('/sample', async (req, res) => { res.json(record) })
        """,
        encoding="utf-8",
    )
    requests = [
        ("GET", "/health", {}, ""),
        ("GET", "/api/users/me", {}, ""),
        ("GET", "/api/users/person?_state=empty", {}, ""),
        ("GET", "/api/users?_state=empty", {}, ""),
        ("GET", "/api/users?_state=unknown", {}, ""),
        ("GET", "/api/users?_state=error&_status=503", {}, ""),
        ("GET", "/api/users?_status=0x1a6", {}, ""),
        ("GET", "/api/users?_status=304", {}, ""),
        (
            "GET",
            "/api/users?_state=empty&_state=error",
            {"X-Mock-State": "unauthorized"},
            "",
        ),
        ("GET", "/api/missing?_state=unauthorized", {}, ""),
        ("GET", "/api/missing?_status=422", {}, ""),
        ("GET", "/api/cart", {}, ""),
        ("GET", "/api/widgets", {}, ""),
        ("GET", "/api/widgets?_state=empty", {}, ""),
        ("GET", "/api/analytics/summary", {}, ""),
        ("GET", "/api/analytics/series", {}, ""),
        ("POST", "/api/analytics/sample", {}, ""),
        ("POST", "/api/cart/promo", {}, ""),
        ("DELETE", "/api/cart/one?_state=empty", {}, ""),
        ("PATCH", "/api/admin/people/admin", {}, ""),
        ("OPTIONS", "/api/users", {}, ""),
        ("OPTIONS", "/health", {}, ""),
        ("GET", "/api/users?_state=error", {}, "set"),
        ("GET", "/api/users", {}, "clear"),
    ]
    checked_headers = [
        "access-control-allow-origin",
        "access-control-allow-methods",
        "access-control-allow-headers",
        "access-control-max-age",
        "x-mock-invalid-state",
        "x-mock-unmatched",
    ]
    scan = scan_handlers(handlers, "demo")
    scanner_fixtures = build_fixture_set("demo", scan["endpoints"], tmp_path)
    portable = serialize_fixture_set(
        build_mock_fixture_set("demo", tmp_path, handlers_path=handlers)
    )
    path = "/widgets/😀"
    seed = seed_from_path("demo", path)
    rng = create_seeded_random(seed)
    numbers = [rng() for _ in range(40)]
    fields = (
        "id",
        "first_name",
        "last_name",
        "fullName",
        "title",
        "contact_email",
        "amount",
        "target_amount",
        "spent",
        "tax",
        "currency",
        "description",
        "content",
        "notes",
        "reason",
        "category_name",
        "institution",
        "type",
        "status",
        "created_at",
        "target_date",
        "enabled",
        "revenue",
        "viewCount",
        "readingStreak",
        "totalWords",
        "change",
        "avg",
        "quantity",
        "rating",
        "month",
        "year",
        "total_sold",
        "page",
        "limit",
        "color",
        "icon",
        "sku",
        "tags",
        "line1",
        "line2",
        "city",
        "province",
        "zip",
        "country",
        "avatar",
        "images",
        "url",
        "account_number",
        "payment_method_id",
        "product_name",
        "variants",
        "unknownField",
    )
    schema = next(
        endpoint["bodySchema"]
        for endpoint in scan["endpoints"]
        if "bodySchema" in endpoint
    )
    generated = generate_records(schema, 8, "demo", path, seed=-93)
    semantics = [
        apply_semantic_rules(field, rng, index) for index, field in enumerate(fields)
    ]
    routes = compile_fixture_routes(portable["endpoints"])
    for value in ("a%2Fb", "%E0%A4%A", "x%20y"):
        found = match_fixture_route(routes, "get", f"/API/USERS/{value}/")
        assert found is not None
        expected = {"a%2Fb": "a/b", "%E0%A4%A": "%E0%A4%A", "x%20y": "x y"}
        assert found.params == {"id": expected[value]}
    browser_module = (
        Path(__file__).resolve().parents[2]
        / "packages/api/testing/mock-server/src/browser/fixture-fetch.ts"
    )
    original = await run_original_provider(
        "testing/mock-server",
        """
        const server = await provider.createMockServer({appType: 'demo', fixturesPath: data.path,
          handlersPath: data.handlers,
          port: 0, logging: false});
        const responses = [];
        try {
          for (const [method, path, headers, action] of data.requests) {
            if (action === 'set') server.setState('GET /users', {state: 'success'});
            if (action === 'clear') {
              server.clearState('GET /users'); server.setDefaultState('empty');
            }
            const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {method, headers});
            const body = await response.text();
            responses.push([response.status, body ? JSON.parse(body) : null,
              data.headers.map(name => response.headers.get(name))]);
          }
          const scan = provider.scanHandlers(data.handlers, 'demo');
          const scanned = provider.buildFixtureSet('demo', scan.endpoints, data.path);
          const seed = provider.seedFromPath('demo', data.seedPath);
          const rng = provider.createSeededRandom(seed);
          const numbers = Array.from({length: 40}, () => rng());
          const semantics = data.fields.map((field, index) => provider.applySemanticRules(field, rng, index));
          const schema = scan.endpoints.find(endpoint => endpoint.bodySchema).bodySchema;
          const generated = provider.generateRecords(schema, 8, 'demo', data.seedPath, {seed: -93});
          const {createFixtureFetch} = await import(data.browser);
          const request = createFixtureFetch({fixtures: data.portable});
          const call = async (method, target, body) => {
            const response = await request(target, {method, body: body && JSON.stringify(body)});
            return [response.status, response.status === 204 ? null : await response.json()];
          };
          const user = await call('GET', '/api/users/me');
          const signOut = await call('POST', '/api/users/log-out');
          const signedOut = await call('GET', '/api/users/me');
          const signIn = await call('POST', '/api/users/log-in', {email: 'demo@example.test'});
          const created = await call('POST', '/api/widgets', {name: 'created'});
          const updated = await call('PATCH', '/api/widgets/' + created[1].id, {name: 'updated'});
          const detail = await call('GET', '/api/widgets/' + created[1].id);
          const removed = await call('DELETE', '/api/widgets/' + created[1].id);
          const list = await call('GET', '/api/widgets');
          console.log(JSON.stringify({fixtures: provider.serializeFixtureSet(server.getFixtures()),
            scan, scanned: provider.serializeFixtureSet(scanned), responses, seed, numbers, semantics, generated,
            browser: {user, signOut, signedOut, signIn, created, updated, detail, removed, list}}));
        } finally { await server.close(); }
        """,
        {
            "path": str(tmp_path),
            "handlers": str(handlers),
            "requests": requests,
            "headers": checked_headers,
            "browser": browser_module.as_uri(),
            "portable": portable,
            "seedPath": path,
            "fields": fields,
        },
        fixtures=[fixture_deps],
    )
    assert scan == original["scan"]
    assert json.loads(json.dumps(scanner_fixtures)) == original["scanned"]
    assert (seed, numbers, semantics, generated) == (
        original["seed"],
        original["numbers"],
        original["semantics"],
        original["generated"],
    )
    browser = original["browser"]
    assert browser["user"][1]["user"]["id"] == "person"
    assert browser["signOut"] == [200, {}]
    assert browser["signedOut"] == [401, {"error": "Unauthorized"}]
    assert browser["signIn"][1]["user"]["id"] == "person"
    assert browser["created"][0] == 201 and browser["created"][1]["name"] == "created"
    assert (
        browser["updated"] == browser["detail"]
        and browser["detail"][1]["name"] == "updated"
    )
    assert browser["removed"] == [204, None]
    assert browser["list"] == [200, {"data": [], "total": 0}]
    server = await create_mock_server(
        "demo", fixtures_path=tmp_path, handlers_path=handlers, port=0, logging=False
    )
    try:
        assert json.loads(json.dumps(server.get_fixtures())) == original["fixtures"]
        async with AsyncClient(base_url=f"http://127.0.0.1:{server.port}") as client:
            for (method, path, headers, action), expected in zip(
                requests, original["responses"], strict=True
            ):
                if action == "set":
                    server.set_state("GET /users", ResponseState())
                if action == "clear":
                    server.clear_state("GET /users")
                    server.set_default_state("empty")
                response = await client.request(method, path, headers=headers)
                assert [
                    response.status_code,
                    response.json() if response.content else None,
                    [response.headers.get(name) for name in checked_headers],
                ] == expected, (method, path)
    finally:
        await server.close()


def test_mock_data_pool_refreshes_on_changes(tmp_path):
    widgets = tmp_path / "widgets.json"
    widgets.write_text('[{"id":"old"}]', encoding="utf-8")
    old = get_app_data_pool(tmp_path, "demo")
    assert old is get_app_data_pool(tmp_path, "demo")
    assert get_app_data_pool(tmp_path, "other")["appType"] == "other"
    widgets.write_text('[{"id":"replacement"}]', encoding="utf-8")
    fresh = get_app_data_pool(tmp_path, "demo")
    assert fresh is not old and fresh["resources"] == {
        "widgets": [{"id": "replacement"}]
    }
    widgets.unlink()
    assert get_app_data_pool(tmp_path, "demo") is None
