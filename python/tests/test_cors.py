"""Verify browser and mobile CORS behavior at the ASGI boundary."""

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest
from fastapi import FastAPI, Response
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.express_cors import (
    ExpressCorsOptions,
    HonoCorsBinding,
    create_express_cors,
    create_hono_cors,
)
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.cors import Cors, CorsOptions, create_cors, parse_origins
from molecule_api.default_bonds import DefaultBonds
from molecule_api.project import from_environment


def test_configured_origins_match_browser_origins_and_keep_credentials(monkeypatch):
    monkeypatch.setenv("NODE_ENV", "development")
    monkeypatch.setenv(
        "APP_ORIGIN",
        " https://WEB.example.test:443/settings/, https://api.example.test:8443 ",
    )
    monkeypatch.setenv("APP_URL_SCHEME", "test-shell")
    monkeypatch.delenv("SITE_ORIGIN", raising=False)
    monkeypatch.delenv("APP_URL", raising=False)
    monkeypatch.delenv("CORS_ORIGIN", raising=False)
    app = from_environment(SQLitePool(":memory:"), [])
    with TestClient(app) as client:
        for origin in (
            "https://web.example.test",
            "https://api.example.test:8443",
            "http://127.0.0.1:5173",
            "capacitor://localhost",
            "test-shell://-",
        ):
            request_headers = {
                "Origin": origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization,content-type",
            }
            response = client.options("/api/users", headers=request_headers)
            assert response.status_code == 204
            assert response.headers["Access-Control-Allow-Origin"] == origin
            assert response.headers["Access-Control-Allow-Credentials"] == "true"
            assert "authorization" in response.headers["Access-Control-Allow-Headers"]
        allowed = client.get("/health", headers={"Origin": "https://web.example.test"})
        assert "set-authorization" in allowed.headers["Access-Control-Expose-Headers"]
        blocked = client.get(
            "/health", headers={"Origin": "https://other.example.test"}
        )
        assert "Access-Control-Allow-Origin" not in blocked.headers
        denied = client.options(
            "/health",
            headers={
                "Origin": "https://other.example.test",
                "Access-Control-Request-Method": "POST",
            },
        )
        assert denied.status_code == 400
        assert "Access-Control-Allow-Origin" not in denied.headers


def test_cors_override_and_origin_normalization(monkeypatch):
    monkeypatch.setenv("NODE_ENV", "production")
    assert parse_origins(
        "http://[0:0::1]:80/foo, https://demo.example.test:443, capacitor://-, https://bücher.example.test/"
    ) == (
        "http://[::1]",
        "https://demo.example.test",
        "capacitor://-",
        "https://xn--bcher-kva.example.test",
    )
    configuration = CorsOptions(
        origins=("https://allowed.example.test",),
        methods=("GET",),
        preflight_status=200,
    )
    app = from_environment(
        SQLitePool(":memory:"), [], providers={"cors": configuration}
    )
    with TestClient(app) as client:
        headers = {
            "Access-Control-Request-Method": "GET",
            "Origin": "https://allowed.example.test",
        }
        assert client.options("/health", headers=headers).status_code == 200
        headers["Access-Control-Request-Method"] = "POST"
        assert client.options("/health", headers=headers).status_code == 400


def test_independent_cors_factory_and_continuing_preflight():
    bonds = BondRegistry()
    cors = Cors(bonds)
    assert not cors.has_cors()
    assert cors.get_cors_factory() is None
    with pytest.raises(LookupError):
        cors.get_cors()
    with pytest.raises(LookupError, match="No CORS middleware factory"):
        cors.create_cors_middleware(CorsOptions())
    cors.set_cors_factory(create_cors)
    assert cors.get_cors_factory() is create_cors
    middleware = cors.create_cors_middleware(
        CorsOptions(
            allow_origin=lambda origin: origin == "https://client.example.test",
            methods=("GET",),
            preflight_continue=True,
        )
    )
    cors.set_cors(middleware)
    assert cors.has_cors() and cors.get_cors() is middleware
    app = FastAPI()
    app.add_middleware(cors.get_cors())

    @app.options("/route")
    def route():
        return Response("Continued", status_code=202, headers={"Vary": "Accept"})

    with TestClient(app) as client:
        headers = {
            "Origin": "https://client.example.test",
            "Access-Control-Request-Method": "GET",
        }
        response = client.options("/route", headers=headers)
        assert response.status_code == 202 and response.text == "Continued"
        assert response.headers["Access-Control-Allow-Origin"] == headers["Origin"]
        assert {"Accept", "Origin"} <= set(response.headers["Vary"].split(", "))
        blocked = client.options(
            "/route", headers={**headers, "Origin": "https://wrong.example.test"}
        )
        assert (
            blocked.status_code == 400
            and "Access-Control-Allow-Origin" not in blocked.headers
        )
        headers.update(
            {"Access-Control-Request-Method": "GET", "Origin": "http://127.0.0.1:5173"}
        )
        assert client.options("/health", headers=headers).status_code == 400


def test_installed_express_cors_bond_reads_env_lazily_per_application(monkeypatch):
    monkeypatch.setenv("NODE_ENV", "production")
    monkeypatch.delenv("SITE_ORIGIN", raising=False)
    monkeypatch.delenv("CORS_ORIGIN", raising=False)
    monkeypatch.delenv("APP_URL", raising=False)
    first = DefaultBonds(SQLitePool(":memory:")).setup("middleware-cors-express").app()
    monkeypatch.setenv("APP_ORIGIN", "https://first.example.test/settings")
    allowed = {"Origin": "https://first.example.test"}
    with TestClient(first) as client:
        assert (
            client.get("/health", headers=allowed).headers[
                "access-control-allow-origin"
            ]
            == allowed["Origin"]
        )
        monkeypatch.setenv("APP_ORIGIN", "https://next.example.test")
        blocked = client.options("/health", headers={"Origin": "http://localhost:5173"})
        assert blocked.status_code == 204
        assert blocked.headers["content-length"] == "0"
        assert "access-control-max-age" not in blocked.headers
        assert "access-control-allow-origin" not in blocked.headers
        assert (
            client.get("/health", headers=allowed).headers[
                "access-control-allow-origin"
            ]
            == allowed["Origin"]
        )
    second = DefaultBonds(SQLitePool(":memory:")).setup("middleware-cors-express").app()
    with TestClient(second) as client:
        assert (
            "access-control-allow-origin"
            not in client.get("/health", headers=allowed).headers
        )
        assert (
            client.get("/health", headers={"Origin": "capacitor://localhost"}).headers[
                "access-control-allow-origin"
            ]
            == "capacitor://localhost"
        )
    configured = Cors(second.state.bonds).create_cors_middleware(
        CorsOptions(origins=("https://next.example.test",), methods=("GET",))
    )
    local = FastAPI()
    local.add_middleware(configured)
    with TestClient(local) as client:
        response = client.options(
            "/",
            headers={
                "Origin": "https://next.example.test",
                "Access-Control-Request-Method": "PATCH",
            },
        )
        assert response.status_code == 204
        assert response.headers["access-control-allow-methods"] == "GET"


@pytest.mark.parametrize("portable", [False, True], ids=["express", "hono"])
def test_cors_factories_match_the_typescript_wire_contract(portable):
    path = os.getenv("MOLECULE_TEST_CORS_JS_DIR")
    if path is None:
        pytest.skip("Set MOLECULE_TEST_CORS_JS_DIR to a pinned cors installation")

    async def allow(origin):
        return origin == "https://dynamic.example.test"

    options = (
        ExpressCorsOptions(),
        ExpressCorsOptions(
            origin=("https://allow.example.test", re.compile(r"\.test-shell$"), None),
            methods=("PATCH", "HEAD"),
            credentials=True,
            exposed_headers=("authorization", "x-pagination"),
            max_age=0,
            preflight_continue=True,
        ),
        ExpressCorsOptions(
            origin=allow, allowed_headers="x-static", options_success_status=200
        ),
        ExpressCorsOptions(origin="https://fixed.example.test"),
        ExpressCorsOptions(origin=False),
    )
    requests = [
        (0, "GET", {}),
        (0, "OPTIONS", {"access-control-request-headers": "x-one, x-two"}),
        (
            1,
            "OPTIONS",
            {
                "origin": "https://allow.example.test",
                "access-control-request-method": "DELETE",
            },
        ),
        (
            1,
            "OPTIONS",
            {
                "origin": "https://allow.test-shell",
                "access-control-request-headers": "x-requested",
            },
        ),
        (1, "GET", {"origin": "https://bad.example.test"}),
        (2, "OPTIONS", {"origin": "https://dynamic.example.test"}),
        (2, "OPTIONS", {"origin": "https://bad.example.test"}),
        (3, "GET", {"origin": "https://bad.example.test"}),
        (4, "OPTIONS", {"origin": "https://allow.example.test"}),
    ]
    if portable:
        requests.extend(
            [
                (5, "GET", {"origin": "capacitor://localhost"}),
                (5, "GET", {"origin": "http://localhost:3000"}),
                (
                    5,
                    "OPTIONS",
                    {
                        "origin": "capacitor-electron://-",
                        "access-control-request-headers": "authorization",
                    },
                ),
            ]
        )
        for origin in ("*", True):
            with pytest.raises(ValueError, match="explicit origin"):
                create_hono_cors(ExpressCorsOptions(origin=origin, credentials=True))
    node_source = """
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const require = createRequire(process.argv[1]);
const nativeCors = require('cors');
if (require('cors/package.json').version !== '2.8.6') throw new Error('Unexpected cors version');
const portable = process.argv[2];
let cors = nativeCors;
let defaultPortable;
if (portable) {
  const directory = pathToFileURL(portable + '/');
  registerHooks({ resolve(specifier, context, next) {
    return next(specifier === '@molecule/api-middleware-cors' &&
      context.parentURL === new URL('provider.ts', directory).href ?
      new URL('defaults.ts', directory).href : specifier, context);
  }});
  const { corsFactory, provider } = await import(new URL('provider.ts', directory));
  for (const origin of ['*', true, undefined]) {
    try {
      corsFactory({ origin, credentials: true });
      throw new Error('The portable guard accepted an implicit credentialed origin.');
    } catch (error) {
      if (!error.message.includes('explicit origin allowlist')) throw error;
    }
  }
  cors = (options = {}) => corsFactory(options);
  defaultPortable = provider;
}
const middlewares = [
  cors(),
  cors({origin: ['https://allow.example.test', /\\.test-shell$/, null], methods: ['PATCH', 'HEAD'],
    credentials: true, exposedHeaders: ['authorization', 'x-pagination'], maxAge: 0,
    preflightContinue: true}),
  cors({origin: (value, done) => done(null, value === 'https://dynamic.example.test'),
    allowedHeaders: 'x-static', optionsSuccessStatus: 200}),
  cors({origin: 'https://fixed.example.test'}),
  cors({origin: false}),
];
if (portable) middlewares.push(defaultPortable);
const server = createServer((req, res) => {
  res.setHeader('Vary', 'Accept');
  res.status = (status) => { res.statusCode = status; return res; };
  middlewares[Number(req.url.slice(1))](req, res, () => {
    res.statusCode = 202;
    res.setHeader('x-downstream', 'yes');
    res.end();
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const results = [];
  for (const [index, method, headers] of JSON.parse(readFileSync(0, 'utf8'))) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/${index}`, {method, headers});
    await response.arrayBuffer();
    results.push([response.status, Object.fromEntries([...response.headers].filter(([name]) =>
      name.startsWith('access-control-') || ['vary', 'x-downstream'].includes(name)))]);
  }
  console.log(JSON.stringify(results));
} finally {
  server.closeAllConnections();
  server.close();
}
"""
    with TemporaryDirectory(dir=path) as temporary:
        if portable:
            root = Path(__file__).resolve().parents[2]
            middleware = (
                root / "packages/api/bonds/middleware/cors-hono/src/provider.ts"
            )
            defaults = root / "packages/api/middleware/cors/src/defaults.ts"
            for source in (middleware, defaults):
                shutil.copyfile(source, Path(temporary) / source.name)
        node = subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                node_source,
                str(Path(path) / "oracle.mjs"),
                temporary if portable else "",
            ],
            input=json.dumps(requests),
            text=True,
            capture_output=True,
            check=True,
            timeout=15,
        )
    expected = json.loads(node.stdout)
    for (index, method, headers), (status, expected_headers) in zip(
        requests, expected, strict=True
    ):
        app = FastAPI()
        if index == len(options):
            app.add_middleware(HonoCorsBinding())
        else:
            factory = create_hono_cors if portable else create_express_cors
            app.add_middleware(factory(options[index]))

        @app.api_route("/", methods=["OPTIONS", "GET"])
        def downstream():
            return Response(
                status_code=202, headers={"Vary": "Accept", "x-downstream": "yes"}
            )

        # Model the pre-existing Express Vary header only after the CORS handler
        # delegates. A handled preflight bypasses the route wholly in ASGI.
        with TestClient(app) as client:
            response = client.request(method, "/", headers=headers)
        if status != 202:
            expected_vary = (
                expected_headers.get("vary", "").removeprefix("Accept").lstrip(", ")
            )
            if expected_vary:
                expected_headers["vary"] = expected_vary
            else:
                del expected_headers["vary"]
        actual_headers = {
            key: value
            for key, value in response.headers.items()
            if key.startswith("access-control-") or key in {"vary", "x-downstream"}
        }
        assert (response.status_code, actual_headers) == (status, expected_headers)
