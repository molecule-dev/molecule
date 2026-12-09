"""Exercise portable Python middleware and session assembly against ASGI and Node."""

import asyncio
import json
import os
import shutil
import subprocess
from base64 import b64encode
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
import pytest
from fastapi import APIRouter, FastAPI, Request, Response
from molecule_api.body_parser import JsonParserOptions
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import HonoBodyParser
from molecule_api.bonds.email_capture import EmailCapture
from molecule_api.bonds.express_cors import HonoCorsBinding
from molecule_api.bonds.hono_cookies import (
    CookieOptions,
    HonoCookieParser,
    import_cookie_key,
    serialize_cookie,
    verify_cookie,
)
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.config import Config
from molecule_api.cookie_parser import CookieParsers
from molecule_api.cors import CorsOptions
from molecule_api.database import DataStore
from molecule_api.database_provider import Databases
from molecule_api.emails import Emails
from molecule_api.hono_project import create_hono_server, setup_default_hono_bonds
from molecule_api.http import ApiError
from molecule_api.jwt import Jwt
from molecule_api.rate_limit import RateLimits
from molecule_api.resources.device_service import DeviceService
from molecule_api.server import DEVICE, USER

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.parametrize("with_database", [False, True])
async def test_portable_server_matches_original_hono_requests_and_errors(
    with_database, resource_database, run_original_provider,
):
    node_dependencies = os.getenv("MOLECULE_TEST_HONO_SERVER_JS_DIR")
    if not node_dependencies:
        pytest.skip("The pinned Hono server fixture is required")
    requests = [
        ("GET", "/health", None),
        ("GET", "/api/echo/some%20name?term=one&term=two&empty=", None),
        ("POST", "/api/body", '{"count":2}'),
        ("POST", "/raw", "not JSON"),
        ("GET", "/api/tagged", None),
        ("GET", "/api/crash", None),
    ]
    headers = [
        "x-content-type-options", "x-xss-protection", "x-frame-options", "referrer-policy",
        "content-security-policy", "strict-transport-security", "x-fixture", "authorization", "set-cookie",
    ]
    original = await run_original_provider("infrastructure/server-default-hono", """
        const body = await import('@molecule/api-middleware-body-parser');
        const cookies = await import('@molecule/api-middleware-cookie-parser');
        const cors = await import('@molecule/api-middleware-cors');
        const bodyProvider = await import('@molecule/api-middleware-body-parser-hono');
        const cookieProvider = await import('@molecule/api-middleware-cookie-parser-hono');
        const corsProvider = await import('@molecule/api-middleware-cors-hono');
        const app = await provider.createServer({production:true, clientAddress:()=> '203.0.113.14',
          setup:async () => {
            body.setBodyParser(bodyProvider.provider);
            cookies.setCookieParser(cookieProvider.provider);
            cors.setCors(corsProvider.provider);
          },
          beforeBodyParser:async (root) => {
            root.post('/raw', async (ctx) => ctx.json({raw:await ctx.req.text()}));
          },
          mount:async (router) => {
            router.get('/echo/:name', (req,res) => res.json({name:req.params.name,query:req.query,ip:req.ip}));
            router.post('/body', (req,res) => res.json({value:req.body}));
            router.get('/tagged', (_req,res) => {
              res.set({'Authorization':'fixture', 'Set-Cookie':'fixture=value', 'X-Fixture':'preserve'});
              throw Object.assign(new Error('Configure fixture provider'), {statusCode:503,errorKey:'config.notConfigured'});
            });
            router.get('/crash', () => { throw new Error('private diagnostic'); });
          },
        });
        const result = [];
        for (const [method,path,body] of data.requests) {
          const response = await app.request(path, {method,...(body === null ? {} :
             {body,headers:{'Content-Type':'application/json'}})});
          const payload = await response.json();
          if (path === '/health') payload.timestamp = new Date(payload.timestamp).toISOString().endsWith('Z');
          result.push({status:response.status,body:payload,
            headers:data.headers.map(name=>response.headers.get(name))});
        }
        console.log(JSON.stringify(result));
        """, {"requests": requests, "headers": headers}, fixtures=(node_dependencies,))

    pool = resource_database if with_database else None
    bonds = setup_default_hono_bonds(
        {"JWT_HMAC_SECRET": uuid4().hex}, pool=pool, store=DataStore(pool) if pool else None,
    )

    async def raw_callback(app: FastAPI) -> None:
        @app.post("/raw")
        async def raw(request: Request) -> dict:
            return {"raw": (await request.body()).decode()}

    async def mount(router: APIRouter) -> None:
        @router.get("/echo/{name}")
        async def echo(name: str, request: Request) -> dict:
            query = {
                key: values[0] if len(values := request.query_params.getlist(key)) == 1 else values
                for key in request.query_params
            }
            return {"name": name, "query": query, "ip": request.client.host}

        @router.post("/body")
        async def body(request: Request) -> dict:
            return {"value": request.state.body}

        @router.get("/tagged")
        async def tagged() -> None:
            raise ApiError(503, "config.notConfigured", "Configure fixture provider", headers={
                "Authorization": "fixture", "Set-Cookie": "fixture=value", "X-Fixture": "preserve",
            })

        @router.get("/crash")
        async def crash() -> None:
            raise RuntimeError("private diagnostic")

    app = await create_hono_server(
        bonds, mount=mount, before_body_parser=raw_callback, production=True,
        client_address=lambda _: "203.0.113.14",
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture.test") as client,
    ):
        result = []
        for method, path, body in requests:
            options = {} if body is None else {"content": body, "headers": {"Content-Type": "application/json"}}
            response = await client.request(method, path, **options)
            payload = response.json()
            if path == "/health":
                timestamp = payload["timestamp"]
                payload["timestamp"] = timestamp.endswith("Z") and datetime.fromisoformat(timestamp).tzinfo is not None
            result.append({"status": response.status_code, "body": payload,
                           "headers": [response.headers.get(name) for name in headers]})
    assert result == original


async def test_portable_asgi_routes_parse_form_and_preserve_the_raw_callback():
    bonds = BondRegistry()
    with pytest.raises(RuntimeError, match="Wire the body parser"):
        await create_hono_server(bonds, mount=lambda _: None)
    with pytest.raises(ValueError, match="body limit"):
        HonoBodyParser().create_json_parser(JsonParserOptions(limit=0))
    with pytest.raises(ValueError, match="allowlist"):
        HonoCorsBinding().create_cors(CorsOptions(origins=("*",)))

    async def setup() -> None:
        setup_default_hono_bonds(
            {"JWT_HMAC_SECRET": uuid4().hex, "APP_ORIGIN": "https://fixture.test"},
            bonds=bonds,
        )

    def before_parser(app: FastAPI) -> None:
        @app.post("/raw")
        async def raw(request: Request) -> dict:
            return {"raw": (await request.body()).decode()}

    def mount(router: APIRouter) -> None:
        @router.post("/body")
        async def read(request: Request) -> dict:
            return {
                "value": request.state.body,
                "wire": (await request.body()).decode(),
            }

    app = await create_hono_server(
        bonds,
        mount=mount,
        setup=setup,
        before_body_parser=before_parser,
        production=True,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://api.fixture.test"
    ) as client:
        health = await client.get("/health")
        assert health.json()["status"] == "ok"
        assert health.json()["timestamp"].endswith("Z")
        assert health.headers["x-content-type-options"] == "nosniff"
        assert health.headers["strict-transport-security"].startswith("max-age=")
        invalid_json = {"content-type": "application/json"}
        assert (
            await client.post("/raw", content="raw", headers=invalid_json)
        ).json() == {"raw": "raw"}
        invalid = await client.post("/api/body", content="raw", headers=invalid_json)
        assert invalid.status_code == 500
        assert invalid.json() == {"error": "Internal Server Error"}
        body = "count=1&payload=%7B%22flag%22%3Atrue%7D&count=2"
        parsed = await client.post(
            "/api/body",
            content=body,
            headers={"content-type": "application/x-www-form-urlencoded"},
        )
        assert parsed.json() == {
            "value": {"count": 2, "payload": {"flag": True}},
            "wire": body,
        }
        for origin, allowed in (
            ("https://fixture.test", True),
            ("https://elsewhere.test", False),
        ):
            preflight = await client.options(
                "/api/body",
                headers={
                    "origin": origin,
                    "access-control-request-method": "POST",
                    "access-control-request-headers": "x-fixture",
                },
            )
            assert preflight.status_code == 204
            assert (
                preflight.headers.get("access-control-allow-origin") == origin
            ) == allowed
            assert preflight.headers["access-control-allow-headers"] == "x-fixture"


async def test_hono_defaults_honor_host_overrides_and_late_database_binding(
    resource_database,
):
    registry = BondRegistry()
    with pytest.raises(ValueError, match="together"):
        setup_default_hono_bonds({}, bonds=registry, pool=resource_database)
    assert not registry.is_bonded("config")
    with pytest.raises(ValueError, match="JWT_HMAC_SECRET"):
        setup_default_hono_bonds({}, bonds=registry)
    assert not registry.is_bonded("device")
    email, limiter = EmailCapture(), MemoryRateLimit()
    assert (
        setup_default_hono_bonds(
            {"JWT_HMAC_SECRET": uuid4().hex, "FIXTURE_HOST": "explicit.example.test"},
            bonds=registry,
            email=email,
            rate_limit=limiter,
        )
        is registry
    )
    assert (
        Config(registry).get_provider().get("FIXTURE_HOST") == "explicit.example.test"
    )
    assert Emails(registry).get_transport() is email
    assert RateLimits(registry).get_provider() is limiter
    device = registry.require("device", as_type=DeviceService)
    assert not Databases(registry).has_pool()
    store = DataStore(resource_database)
    Databases(registry).set_store(store)
    assert device.store is store

    async def mount(_: APIRouter) -> APIRouter:
        router = APIRouter()

        @router.get("/client")
        async def address(request: Request) -> dict:
            return {"address": request.client.host if request.client else None}

        return router

    app = await create_hono_server(
        registry, mount=mount, client_address=lambda _: "203.0.113.14"
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"
    ) as client:
        response = await client.get(
            "/api/client/", headers={"x-forwarded-for": "192.0.2.12"}
        )
    assert response.status_code == 200
    assert response.json() == {"address": "203.0.113.14"}
    assert "strict-transport-security" not in response.headers


async def test_portable_signup_uses_scrypt_jwt_and_the_selected_database(
    resource_database,
):
    bonds = setup_default_hono_bonds(
        {"JWT_HMAC_SECRET": uuid4().hex},
        pool=resource_database,
        store=DataStore(resource_database),
    )
    app = await create_hono_server(
        bonds, mount=lambda _: None, resources=(USER, DEVICE)
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"
        ) as client,
    ):
        signup = await client.post(
            "/api/users",
            json={
                "email": "portable@example.test",
                "name": "Portable Fixture",
                "password": f"Aa1!{uuid4().hex}",
            },
        )
        assert signup.status_code == 201
        token = signup.json()["accessToken"]
        assert (await Jwt(bonds).verify_async(token))["userId"]
        headers = {"authorization": f"Bearer {token}"}
        assert (await client.get("/api/users/me", headers=headers)).status_code == 200
        assert (await client.get("/api/devices", headers=headers)).status_code == 200
        assert (
            await client.post("/api/users/logout", headers=headers)
        ).status_code == 200
        assert (await client.get("/api/users/me", headers=headers)).status_code == 401


async def test_hono_json_and_form_parsers_match_the_fetch_bond():
    oracle = os.getenv("MOLECULE_TEST_SCRYPT_JS_DIR")
    if not oracle:
        pytest.skip("Pinned TypeScript body parser dependencies are unavailable")
    source = ROOT / "packages/api/bonds/middleware/body-parser-hono/src/provider.ts"
    cases = [
        (
            "global",
            "application/json; charset=iso-8859-1",
            b'\xef\xbb\xbf{"text":"\xff"}',
        ),
        ("global", "application/json", b"false"),
        ("global", "application/json", b'{"unterminated":'),
        (
            "global",
            "application/x-www-form-urlencoded",
            b"?x=42&flag=true&&x=43&bytes=%FF",
        ),
        ("global", "application/x-www-form-urlencoded", b"x=1&" * 100 + b"extra=1"),
        ("global", "multipart/form-data", b"multipart wire bytes"),
        ("route", "application/vnd.fixture+json", b"42"),
        ("route", "application/vnd.fixture+json", b"[" + b"0," * 270 + b"0]"),
        ("route", "text/plain", b"not selected"),
        ("route", "application/json", b"not selected by the vendor MIME pattern"),
        ("route", "application/vnd.fixture+json", b""),
    ]
    with TemporaryDirectory(dir=oracle) as temporary:
        target = Path(temporary)
        shutil.copyfile(source, target / "body.ts")
        node = await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--input-type=module",
                "-e",
                """
                import { readFileSync } from 'node:fs';
                import { pathToFileURL } from 'node:url';
                const { provider, jsonParserFactory } =
                  await import(pathToFileURL(process.cwd() + '/body.ts').href);
                const route = jsonParserFactory({ limit: '.5kb', strict: false, type: 'application/*+json' });
                const output = [];
                for (const [mode, contentType, data] of JSON.parse(readFileSync(0, 'utf8'))) {
                  const fetchRequest = new Request('https://fixture.test/', {
                    method: 'POST', headers: {'content-type': contentType}, body: Buffer.from(data, 'base64'),
                  });
                  let status = 200;
                  let error;
                  const req = { fetchRequest };
                  const res = {
                    status(value) { status = value; return this; },
                    send(value) { error = value; },
                  };
                  await (mode === 'global' ? provider : route)(req, res, problem => {
                    if (problem) { status = 500; error = { error: 'Internal Server Error' }; }
                  });
                  output.push([status, error ?? { body: req.body, raw: req.rawBody ?? null }]);
                }
                console.log(JSON.stringify(output));
                """,
            ],
            cwd=target,
            input=json.dumps(
                [(mode, mime, b64encode(raw).decode()) for mode, mime, raw in cases]
            ),
            check=True,
            capture_output=True,
            timeout=20,
            text=True,
        )
    global_app, route_app = FastAPI(), FastAPI()
    parser = HonoBodyParser()
    global_app.add_middleware(parser.wrap)
    route_app.add_middleware(
        parser.create_json_parser(
            JsonParserOptions(limit=".5kb", strict=False, types=("application/*+json",))
        )
    )

    @route_app.post("/")
    @global_app.post("/")
    async def handler(request: Request) -> dict:
        raw = getattr(request.state, "raw_body", None)
        return {
            "body": request.state.body,
            "raw": raw.decode("utf-8-sig", errors="replace")
            if raw is not None
            else None,
        }

    actual = []
    for mode, mime, data in cases:
        transport = httpx.ASGITransport(
            app=global_app if mode == "global" else route_app
        )
        async with httpx.AsyncClient(
            transport=transport, base_url="https://fixture.test"
        ) as client:
            response = await client.post(
                "/", content=data, headers={"content-type": mime}
            )
        actual.append([response.status_code, response.json()])
    assert actual == json.loads(node.stdout)


async def test_hono_cookie_round_trip_and_rejection():
    secret = uuid4().hex
    key = await import_cookie_key(secret)
    value = 'j:{"message":"fixture ☕"}'
    header = await serialize_cookie("signed", value, CookieOptions(signed=True), key)
    encoded = header.split(";", 1)[0]
    parser = HonoCookieParser([uuid4().hex, secret])
    ordinary, signed = parser.parse('quote="fixture"; malformed=%AA; ' + encoded)
    assert ordinary == {"quote": '"fixture"', "malformed": "%AA"}
    assert signed == {"signed": {"message": "fixture ☕"}}
    signature = encoded.rsplit(".", 1)[1].replace("%2F", "/").replace("%2B", "+")
    assert await verify_cookie(value, signature, key)
    assert not await verify_cookie(value + "x", signature, key)
    with pytest.raises(ValueError, match="name"):
        await serialize_cookie("fixture\r\n", "value", CookieOptions())
    expired = await serialize_cookie("fixture", "value", CookieOptions(max_age=-1))
    assert "; Max-Age=-1; Path=/; Expires=" in expired


async def test_hono_requests_can_sign_responses_with_the_current_key():
    current, previous = uuid4().hex, uuid4().hex
    bonds = setup_default_hono_bonds({"JWT_HMAC_SECRET": uuid4().hex})
    CookieParsers(bonds).set_cookie_parser(HonoCookieParser([current, previous]))

    def mount(router: APIRouter) -> None:
        @router.get("/cookies")
        async def cookies(request: Request) -> Response:
            assert request.state.signed_cookies == {"prior": "fixture"}
            header = await serialize_cookie(
                "current",
                "fixture",
                CookieOptions(signed=True),
                request.state.cookie_key,
            )
            return Response(headers={"Set-Cookie": header})

    previous_header = await serialize_cookie(
        "prior",
        "fixture",
        CookieOptions(signed=True),
        await import_cookie_key(previous),
    )
    app = await create_hono_server(bonds, mount=mount)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"
    ) as client:
        response = await client.get(
            "/api/cookies", headers={"cookie": previous_header.split(";", 1)[0]}
        )
    header = response.headers["set-cookie"].split(";", 1)[0]
    assert HonoCookieParser(current).parse(header)[1] == {"current": "fixture"}
    assert HonoCookieParser(previous).parse(header)[1] == {"current": False}


async def test_hono_cookie_serialization_matches_the_typescript_bond():
    oracle = os.getenv("MOLECULE_TEST_SCRYPT_JS_DIR")
    if not oracle:
        pytest.skip("The pinned TypeScript cookie dependency is unavailable")
    source = ROOT / "packages/api/bonds/middleware/cookie-parser-hono/src"
    secret = uuid4().hex
    value = "café /! fixture"
    key = await import_cookie_key(secret)
    with TemporaryDirectory(dir=oracle) as temporary:
        target = Path(temporary)
        for name in ("provider", "serialize"):
            shutil.copyfile(source / f"{name}.ts", target / f"{name}.ts")
        result = await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--input-type=module",
                "-e",
                """
                import {readFileSync} from 'node:fs';
                import {registerHooks} from 'node:module';
                import {pathToFileURL} from 'node:url';
                registerHooks({resolve(specifier, context, next) {
                  return next(specifier === './serialize.js' ? './serialize.ts' : specifier, context);
                }});
                const {importCookieKey, serializeCookie} =
                  await import(pathToFileURL(process.cwd() + '/serialize.ts').href);
                const {cookieParserFactory} =
                  await import(pathToFileURL(process.cwd() + '/provider.ts').href);
                const {secret, value} = JSON.parse(readFileSync(0, 'utf8'));
                const key = await importCookieKey(secret);
                const options = {signed: true, path: '/api', domain: 'fixture.test',
                  secure: true, httpOnly: true, partitioned: true, priority: 'high',
                  sameSite: 'lax', expires: new Date('2030-01-01T00:00:00Z')};
                const header = await serializeCookie('fixture-id', value, options, key);
                const cookie = header.split(';')[0];
                const wire = 'quote="fixture"; malformed=%AA; ' + cookie + '; fixture-id=alternate';
                const request = {headers: {cookie: wire}};
                await cookieParserFactory([secret, 'unused'])(request, undefined, () => {});
                const again = await serializeCookie('fixture-id', value, options, request.cookieKey);
                console.log(JSON.stringify({header, wire, again, plain: request.cookies, signed: request.signedCookies}));
                """,
            ],
            cwd=target,
            input=json.dumps({"secret": secret, "value": value}),
            check=True,
            capture_output=True,
            timeout=20,
            text=True,
        )
    options = CookieOptions(
        signed=True,
        path="/api",
        domain="fixture.test",
        secure=True,
        http_only=True,
        partitioned=True,
        priority="high",
        same_site="lax",
        expires=datetime(2030, 1, 1, tzinfo=UTC),
    )
    compared = json.loads(result.stdout)
    assert (
        await serialize_cookie("fixture-id", value, options, key)
        == compared["header"]
        == compared["again"]
    )
    plain, signed = HonoCookieParser([secret, "unused"]).parse(compared["wire"])
    assert plain == compared["plain"] and signed == compared["signed"]
