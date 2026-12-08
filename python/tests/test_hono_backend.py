"""Exercise portable Python middleware and session assembly against ASGI and Node."""

import asyncio
import json
import os
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import uuid4

import httpx
import pytest
from fastapi import APIRouter, FastAPI, Request
from molecule_api.body_parser import JsonParserOptions
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import HonoBodyParser
from molecule_api.bonds.express_cors import HonoCorsBinding
from molecule_api.bonds.hono_cookies import (
    CookieOptions,
    HonoCookieParser,
    import_cookie_key,
    serialize_cookie,
    verify_cookie,
)
from molecule_api.cors import CorsOptions
from molecule_api.database import DataStore
from molecule_api.hono_project import create_hono_server, setup_default_hono_bonds
from molecule_api.jwt import Jwt
from molecule_api.server import DEVICE, USER

ROOT = Path(__file__).resolve().parents[2]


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
        assert health.headers["x-content-type-options"] == "nosniff"
        assert health.headers["strict-transport-security"].startswith("max-age=")
        invalid_json = {"content-type": "application/json"}
        assert (
            await client.post("/raw", content="raw", headers=invalid_json)
        ).json() == {"raw": "raw"}
        assert (
            await client.post("/api/body", content="raw", headers=invalid_json)
        ).status_code == 400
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


async def test_hono_cookie_serialization_matches_the_typescript_bond():
    oracle = os.getenv("MOLECULE_TEST_SCRYPT_JS_DIR")
    if not oracle:
        pytest.skip("The pinned TypeScript cookie dependency is unavailable")
    source = ROOT / "packages/api/bonds/middleware/cookie-parser-hono/src/serialize.ts"
    secret = uuid4().hex
    value = "café /! fixture"
    key = await import_cookie_key(secret)
    with NamedTemporaryFile(dir=oracle, suffix=".ts") as ts_file:
        ts_file.write(source.read_bytes())
        ts_file.flush()
        result = await asyncio.to_thread(
            subprocess.run,
            [
                "node",
                "--input-type=module",
                "-e",
                """
                import {readFileSync} from 'node:fs';
                import {pathToFileURL} from 'node:url';
                const {importCookieKey, serializeCookie} =
                  await import(pathToFileURL(process.argv[1]).href);
                const {secret, value} = JSON.parse(readFileSync(0, 'utf8'));
                const key = await importCookieKey(secret);
                const options = {signed: true, path: '/api', domain: 'fixture.test',
                  secure: true, httpOnly: true, partitioned: true, priority: 'high',
                  sameSite: 'lax', expires: new Date('2030-01-01T00:00:00Z')};
                console.log(await serializeCookie('fixture-id', value, options, key));
                """,
                ts_file.name,
            ],
            cwd=oracle,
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
    assert (
        await serialize_cookie("fixture-id", value, options, key)
        == result.stdout.strip()
    )
