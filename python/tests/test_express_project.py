"""Check the Python ASGI factory against the original live Express server."""

import asyncio
import os
import signal
import socket
import ssl
from pathlib import Path

import httpx
import pytest
from fastapi import APIRouter, Request
from molecule_api.body_parser import BodyParser
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import AsgiBodyParser
from molecule_api.bonds.express_cors import ExpressCorsBinding
from molecule_api.cookie_parser import CookieParser, CookieParsers
from molecule_api.cors import Cors
from molecule_api.database_provider import Databases
from molecule_api.express_project import (
    ExpressUnauthorized,
    create_server_factory,
    prepare_server,
    register_server_created_hook,
)
from molecule_api.http import ApiError
from molecule_api.process_lifecycle import DrainHook, ProcessLifecycle, ShutdownHook


def setup_middleware(bonds):
    BodyParser(bonds).set_provider(AsgiBodyParser())
    CookieParsers(bonds).set_cookie_parser(CookieParser())
    Cors(bonds).set_cors(ExpressCorsBinding())


@pytest.mark.parametrize("lifecycle_enabled", [True, False])
async def test_express_factory_matches_live_routes_and_boot_order(
    lifecycle_enabled, run_original_provider
):
    fixture = os.getenv("MOLECULE_TEST_EXPRESS_SERVER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Express factory fixture is required")
    requests = [
        ("GET", "/health", None),
        ("GET", "/health/live", None),
        ("GET", "/health/ready", None),
        ("POST", "/raw", "preserved bytes, not JSON"),
        ("POST", "/api/parsed", '{"number":3}'),
        ("GET", "/api/winner", None),
        ("GET", "/api/refused", None),
        ("GET", "/api/config", None),
        ("GET", "/api/failure", None),
    ]
    headers = [
        "x-content-type-options",
        "x-xss-protection",
        "x-frame-options",
        "referrer-policy",
        "content-security-policy",
        "strict-transport-security",
        "cache-control",
    ]
    original = await run_original_provider(
        "infrastructure/server-default-express",
        """
        process.env.NODE_ENV = 'production';
        const {once} = await import('node:events');
        const {default:express} = await import('express');
        const body = await import('@molecule/api-middleware-body-parser');
        const cookies = await import('@molecule/api-middleware-cookie-parser');
        const cors = await import('@molecule/api-middleware-cors');
        const lifecycle = await import('@molecule/api-process-lifecycle');
        const bodyProvider = await import('@molecule/api-middleware-body-parser-express');
        const cookieProvider = await import('@molecule/api-middleware-cookie-parser-express');
        const corsProvider = await import('@molecule/api-middleware-cors-express');
        const order = [];
        let server;
        provider.registerServerCreatedHook((listener) => { server = listener; });
        const create = provider.createServerFactory({
          lifecycle: {disabled: !data.lifecycle},
          runMigrations: async () => order.push(`migration:${lifecycle.hasProvider()}`),
          setupBonds: async () => {
            order.push('bonds');
            body.setBodyParser(bodyProvider.provider);
            cookies.setCookieParser(cookieProvider.provider);
            cors.setCors(corsProvider.provider);
          },
          postBondsSetup: async () => order.push('post'),
          getRouter: async () => {
            order.push('router');
            const router = express.Router();
            router.post('/parsed', (req,res) => res.json(req.body));
            router.get('/winner', (_req,res) => res.json({winner:'resource'}));
            router.get('/refused', () => { throw 'Unauthorized.'; });
            router.get('/config', () => { throw Object.assign(new Error('Configure example.'),
                {statusCode:503,errorKey:'config.notConfigured'}); });
            router.get('/failure', () => { throw new Error('private fixture failure'); });
            return {router};
          },
          preBodyParser: async app => {
            order.push('raw');
            app.post('/raw', express.raw({type:'application/json'}), (req,res) => res.json({raw:req.body.toString()}));
          },
          preApiRouter: async app => {
            order.push('before-api');
            app.get('/api/winner', (_req,res) => res.json({winner:'custom'}));
          },
        });
        await create(0);
        if (!server.listening) await once(server,'listening');
        const results = [];
        try {
          for (const [method, path, body] of data.requests) {
            const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
              method, headers: {'Content-Type':'application/json'}, body:body ?? undefined,
            });
            const text = await response.text();
            let value = response.headers.get('Content-Type')?.includes('/json') ? JSON.parse(text) : text;
            if (value && typeof value === 'object') { delete value.timestamp; delete value.uptimeMs; }
            results.push([response.status, value, data.headers.map(name=>response.headers.get(name))]);
          }
          console.log(JSON.stringify({order, results}));
        } finally {
          await new Promise((ok,fail) => server.close(error => error ? fail(error) : ok()));
        }
        """,
        {"requests": requests, "headers": headers, "lifecycle": lifecycle_enabled},
        fixtures=(fixture,),
    )

    bonds, order = BondRegistry(), []

    def migrations():
        order.append(f"migration:{str(ProcessLifecycle(bonds).has_provider()).lower()}")

    def setup():
        order.append("bonds")
        setup_middleware(bonds)

    def get_router():
        order.append("router")
        router = APIRouter()

        @router.post("/parsed")
        async def parsed(request: Request):
            return await request.json()

        @router.get("/winner")
        async def winner():
            return {"winner": "resource"}

        @router.get("/refused")
        async def refused():
            raise ExpressUnauthorized(punctuation=True)

        @router.get("/config")
        async def config():
            raise ApiError(503, "config.notConfigured", "Configure example.")

        @router.get("/failure")
        async def failure():
            raise RuntimeError("private fixture failure")

        return router

    def before_body(app):
        order.append("raw")

        @app.post("/raw")
        async def raw(request: Request):
            return {"raw": (await request.body()).decode()}

    def before_api(app):
        order.append("before-api")

        @app.get("/api/winner")
        async def winner():
            return {"winner": "custom"}

    factory = create_server_factory(
        bonds,
        setup_bonds=setup,
        run_migrations=migrations,
        get_router=get_router,
        pre_body_parser=before_body,
        post_bonds_setup=lambda: order.append("post"),
        pre_api_router=before_api,
        lifecycle_enabled=lifecycle_enabled,
        production=True,
    )
    app = await factory()
    assert order == original["order"]
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        for (method, path, body), (status, value, expected_headers) in zip(
            requests, original["results"], strict=True
        ):
            response = await client.request(
                method, path, content=body, headers={"Content-Type": "application/json"}
            )
            assert response.status_code == status
            payload = (
                response.json()
                if "/json" in response.headers["Content-Type"]
                else response.text
            )
            if isinstance(payload, dict):
                payload.pop("timestamp", None)
                payload.pop("uptimeMs", None)
            assert payload == value
            assert [response.headers.get(name) for name in headers] == expected_headers


@pytest.mark.parametrize("tls", [False, True])
async def test_express_factory_live_listener_and_database(resource_database, tls):
    bonds, called = BondRegistry(), []
    transitions, exits = [], []
    store = Databases(bonds)
    store.set_pool(resource_database)

    async def migrate():
        await resource_database.query("SELECT 1")
        called.append("migration")

    async def attached(listener):
        assert listener.config.timeout_keep_alive == 65
        assert listener.config.timeout_graceful_shutdown == 2
        assert not listener.started
        called.append("listener")

    def setup():
        setup_middleware(bonds)
        register_server_created_hook(bonds, attached)
        lifecycle = ProcessLifecycle(bonds)
        lifecycle.register_drain_hook(
            DrainHook("fixture", lambda reason: transitions.append(reason))
        )
        lifecycle.register_shutdown_hook(
            ShutdownHook("fixture", lambda: transitions.append("closed"))
        )

    def get_router():
        router = APIRouter()

        @router.get("/database")
        async def query():
            await resource_database.query("SELECT 1")
            return {"database": "ready"}

        return router

    app = await create_server_factory(
        bonds,
        setup_bonds=setup,
        run_migrations=migrate,
        get_router=get_router,
        draining_response_headers=lambda request: (
            {"Fly-Replay": "elsewhere=true"}
            if request.query_params.get("handoff") == "1"
            else {}
        ),
    )()
    certificate = None
    async with prepare_server(
        app,
        port=0,
        https=tls,
        drain_timeout_ms=1500,
        flip_wait_ms=250,
        exit=exits.append,
    ) as server:
        assert called == ["migration", "listener"]
        verify = True
        scheme = "http"
        if tls:
            certificate = Path(server.config.ssl_certfile)
            assert Path(server.config.ssl_keyfile).stat().st_mode & 0o777 == 0o600
            verify = ssl.create_default_context(cafile=certificate)
            scheme = "https"

        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
            running = asyncio.create_task(server.serve(sockets=[listener]))
            try:
                async with asyncio.timeout(12):
                    while not server.started:
                        if running.done():
                            await running
                            raise AssertionError(
                                "The ASGI listener exited during startup"
                            )
                        await asyncio.sleep(0.01)
                async with httpx.AsyncClient(
                    base_url=f"{scheme}://127.0.0.1:{port}", verify=verify
                ) as client:
                    assert (await client.get("/api/database")).json() == {
                        "database": "ready"
                    }
                    assert (await client.get("/health")).json()["status"] == "ok"
                    assert (
                        "Fly-Replay"
                        not in (await client.get("/health/ready?handoff=1")).headers
                    )
                    assert signal.getsignal(signal.SIGTERM) == server.handle_exit
                    signal.raise_signal(signal.SIGTERM)
                    during_drain = await client.get("/health/ready?handoff=1")
                    assert during_drain.status_code == 503
                    assert during_drain.headers["Connection"] == "close"
                    assert during_drain.headers["Fly-Replay"] == "elsewhere=true"
                    assert during_drain.json()["status"] == "draining"
                    liveness = await client.get("/health/live?handoff=1")
                    assert (
                        liveness.status_code == 200
                        and "Fly-Replay" not in liveness.headers
                    )
                    query = await client.get("/api/database?handoff=1")
                    assert (
                        query.status_code == 200 and "Fly-Replay" not in query.headers
                    )
                await asyncio.wait_for(asyncio.shield(running), 8)
            finally:
                if not running.done():
                    server.should_exit = True
                    await asyncio.wait_for(running, 8)
    assert transitions == ["SIGTERM", "closed"]
    assert exits == [0]
    if certificate:
        assert not certificate.exists()
    async with prepare_server(app, port=0, https=False, drain_timeout_ms=1500):
        assert called == ["migration", "listener"]
