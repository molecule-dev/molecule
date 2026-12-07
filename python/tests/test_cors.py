"""Verify browser and mobile CORS behavior at the ASGI boundary."""

import pytest
from fastapi import FastAPI, Response
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.cors import Cors, CorsOptions, create_cors, parse_origins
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
        "http://[::1]:80/foo, https://demo.example.test:443, capacitor://-"
    ) == ("http://[::1]", "https://demo.example.test", "capacitor://-")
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
