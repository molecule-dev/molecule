"""Molecule HTTP resource contracts, including cross-runtime session shapes."""

import secrets
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.env_config import EnvConfig
from molecule_api.bonds.memory_cache import MemoryCache
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.i18n import I18n, interpolate
from molecule_api.locales import translations
from molecule_api.project import from_environment
from molecule_api.rate_limit import RateLimitProvider, RateLimitResult
from molecule_api.server import DEVICE, USER, create_app
from molecule_api.session import DEFAULT_AUTH_OPTIONS, AuthOptions


def test_registry_scopes_provider_names_and_applications():
    one, two = BondRegistry(), BondRegistry()
    singleton = object()
    named = object()
    one.bond("category", singleton)
    one.bond("category", "named", named)
    assert one.require("category") is singleton
    assert one.require("category", "named") is named
    assert one.get_all("category") == {"named": named}
    assert not two.is_bonded("category")
    with pytest.raises(LookupError):
        two.require("category")
    assert one.unbond("category", "named")
    assert not one.unbond("category", "named")
    one.unbond_all("category")
    assert not one.is_bonded("category")
    one.bond("category", singleton)
    one.clear()
    assert not one.is_bonded("category")


async def test_registry_validates_expected_bonds_and_reuses_lazy_providers(
    monkeypatch, caplog
):
    bonds = BondRegistry()
    signals = []
    analytics, logger = bonds.get_analytics(), bonds.get_logger()
    await analytics.track({"name": "optional"})
    monkeypatch.setenv("LOG_LEVEL", "silent")
    logger.error("hidden fixture")
    assert "hidden fixture" not in caplog.text

    class Tracker:
        async def identify(self, user):
            signals.append(user["userId"])

        async def track(self, event):
            signals.append(event["name"])

        async def page(self, page):
            signals.append(page["path"])

    class Sink:
        def debug(self, message):
            signals.append(message)

    bonds.bond("analytics", Tracker())
    bonds.bond("logger", Sink())
    await analytics.identify({"userId": "fixture-user"})
    await analytics.track({"name": "fixture-event"})
    await analytics.page({"path": "/fixture"})
    logger.debug("bonded fixture")
    assert signals == ["fixture-user", "fixture-event", "/fixture", "bonded fixture"]

    bonds.expect_bond("cache")
    bonds.expect_bond("oauth")
    named = object()
    bonds.bond("oauth", "fixture", named)
    with pytest.raises(
        LookupError, match="Missing required bond providers: cache"
    ) as failed:
        bonds.validate_bonds()
    assert "expected as singletons: oauth" in str(failed.value)
    bonds.unexpect_bond("oauth")
    bonds.bond_singleton("cache", named)
    assert bonds.get_singleton("cache") is named
    assert bonds.require_singleton("cache") is named
    members = bonds.get_all_named("oauth")
    assert members is bonds.registry.named["oauth"]
    assert bonds.get_named("oauth", "fixture") is named
    assert bonds.unbond_named("oauth", "fixture") and not members
    bonds.bond_named("oauth", "fixture", named)
    assert members["fixture"] is named
    assert bonds.require_named("oauth", "fixture") is named
    bonds.validate_bonds()
    bonds.configure(strict=True)
    bonds.configure(verbose=True)
    assert bonds.config.strict and bonds.config.verbose
    with pytest.raises(ValueError, match="already bonded"):
        bonds.bond("cache", object())
    with pytest.raises(ValueError, match="oauth:fixture"):
        bonds.bond("oauth", "fixture", object())
    bonds.bond("cache", None)
    assert bonds.get("cache") is None
    assert bonds.require("oauth", "fixture") is named
    bonds.reset()
    with pytest.raises(LookupError, match="cache"):
        bonds.validate_bonds()


def app(options=DEFAULT_AUTH_OPTIONS, *, rate_limit: RateLimitProvider | None = None):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    if rate_limit is not None:
        bonds.bond("rate-limit", rate_limit)
    return create_app(bonds, [USER, DEVICE], auth=options)


def signup(client: TestClient, email: str = "demo@example.test"):
    response = client.post(
        "/api/users",
        json={
            "email": email,
            "username": email.split("@")[0],
            "password": "valid-password",
            "twoFactorEnabled": True,
            "planKey": "untrusted",
        },
    )
    assert response.status_code == 201
    result = response.json()
    assert result["props"] == result["user"]
    assert not result["user"]["twoFactorEnabled"] and result["user"]["planKey"] is None
    return response


def test_cookie_restore_header_auth_device_revoke_and_health():
    with TestClient(app()) as client:
        assert client.get("/health/ready").json() == {"status": "ok"}
        created = signup(client, "Demo@Example.test")
        user = created.json()["user"]
        token = created.json()["accessToken"]
        bearer = {"authorization": f"Bearer {token}"}
        assert user["email"] == "demo@example.test"
        assert created.headers["authorization"] == bearer["authorization"]
        assert len(created.headers.get_list("set-cookie")) == 3
        assert client.get("/api/users/me").json()["user"] == user
        assert "accessToken" not in client.get("/api/users/me").json()
        assert (
            client.get("/api/users/me", headers=bearer).json()["accessToken"] == token
        )
        response = client.post(
            "/api/users/logout", headers={"sec-fetch-site": "same-site"}
        )
        assert response.status_code == 401
        devices = client.get("/api/devices").json()
        device_id = devices[0]["id"]
        assert devices[0]["isCurrent"] is True
        updated = client.patch(f"/api/devices/{device_id}", json={"name": "New name"})
        assert updated.json()["props"]["name"] == "New name"
        assert client.delete(f"/api/devices/{device_id}").json() == {
            "props": {"id": device_id}
        }
        assert client.get("/api/users/me", headers=bearer).status_code == 401


@pytest.mark.parametrize("production", [False, True])
def test_default_server_adds_security_headers_to_success_and_error(monkeypatch, production):
    monkeypatch.setenv("NODE_ENV", "production" if production else "development")
    with TestClient(app()) as client:
        for path, status in (("/health", 200), ("/api/users/me", 401), ("/absent", 404)):
            response = client.get(path)
            assert response.status_code == status
            assert response.headers["X-Content-Type-Options"] == "nosniff"
            assert response.headers["X-Frame-Options"] == "DENY"
            assert response.headers["X-XSS-Protection"] == "0"
            assert response.headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
            assert response.headers["Content-Security-Policy"] == "frame-ancestors 'none'"
            assert response.headers.get("Strict-Transport-Security") == (
                "max-age=31536000; includeSubDomains; preload" if production else None
            )


def test_credentials_and_same_device_and_profile_reauthentication():
    with TestClient(app()) as client:
        signup(client)
        assert (
            client.post(
                "/api/users/log-in",
                json={"email": "none@example.test", "password": "invalid"},
            ).status_code
            == 403
        )
        assert (
            client.post(
                "/api/users/log-in",
                json={"email": " DE MO@example.test ", "password": "valid-password"},
            ).status_code
            == 403
        )
        logged_in = client.post(
            "/api/users/log-in",
            json={"email": " DEMO@example.test ", "password": "valid-password"},
        )
        assert logged_in.status_code == 200
        assert len(client.get("/api/devices").json()) == 1
        attempted = client.patch(
            "/api/users/me", json={"email": "changed@example.test"}
        )
        assert attempted.status_code == 400
        assert attempted.json()["errorKey"] == "user.error.currentPasswordRequired"
        updated = client.patch(
            "/api/users/me",
            json={"email": "changed@example.test", "currentPassword": "valid-password"},
        )
        assert updated.json()["props"]["email"] == "changed@example.test"
        assert client.post("/api/users/logout").json() == {"success": True}
        assert client.get("/api/users/me").status_code == 401


@pytest.mark.parametrize("method", ["PATCH", "POST"])
def test_token_only_mount_and_other_devices_revoked_on_password_change(method):
    with TestClient(app(AuthOptions(scheme="Token"))) as client:
        created = signup(client)
        assert "set-cookie" not in created.headers
        original = {"authorization": created.headers["authorization"]}
        signed_in = client.post(
            "/api/users/log-in",
            json={
                "username": "demo",
                "password": "valid-password",
                "deviceName": "Other",
            },
        )
        second = {"authorization": signed_in.headers["authorization"]}
        assert client.request(
            method,
            "/api/users/me/password",
            headers=second,
            json={
                "currentPassword": "valid-password",
                "newPassword": "new-password",
            },
        ).json() == {"success": True}
        assert client.get("/api/users/me", headers=original).status_code == 401
        assert client.get("/api/users/me", headers=second).status_code == 200


def test_auth_limits_account_attempts_and_reports_scoped_budget():
    class FixtureLimits(MemoryRateLimit):
        blocked = False

        def __init__(self) -> None:
            super().__init__()
            self.calls = []

        async def consume(self, key, cost=1, *, window_ms=None, maximum=None):
            self.calls.append((key, maximum))
            if self.blocked and key == "auth:auth:acct:demo":
                return RateLimitResult(False, 0, 10, datetime.now(UTC), retry_after=31)
            return await super().consume(
                key, cost, window_ms=window_ms, maximum=maximum
            )

    limits = FixtureLimits()
    with TestClient(app(rate_limit=limits)) as client:
        created = signup(client)
        assert created.headers["ratelimit-limit"] == "10"
        assert created.headers["ratelimit-remaining"] == "9"
        assert created.headers["ratelimit-reset"].isdigit()
        assert limits.calls[-2:] == [
            ("auth:auth:acct:demo", 10),
            ("auth:auth:acct:demo@example.test", 10),
        ]
        limits.blocked = True
        rejected = client.post(
            "/api/users/log-in",
            json={"username": " DEMO ", "password": "valid-password"},
        )
        assert rejected.status_code == 429
        assert rejected.json()["errorKey"] == "user.error.tooManyRequests"
        assert rejected.headers["retry-after"] == "31"
        assert rejected.headers["ratelimit-remaining"] == "0"

        invalid = client.post(
            "/api/users/log-in",
            json={"username": "fixture-other", "password": "invalid"},
        )
        assert invalid.status_code == 403
        assert invalid.headers["ratelimit-limit"] == "10"
        assert "retry-after" not in invalid.headers

        changed = client.post(
            "/api/users/me/password",
            headers={"authorization": created.headers["authorization"]},
            json={"currentPassword": "valid-password", "newPassword": "new-password"},
        )
        assert changed.status_code == 200
        assert limits.calls[-1][0].startswith("auth:credential-change:acct:")
        assert limits.calls[-1][1] == 10


def test_generated_projects_bond_optional_configuration_and_cache():
    config = EnvConfig({"MOLECULE_TEST": "available"})
    memory = MemoryCache()
    locale = I18n(BondRegistry())
    messages = translations("@molecule/api-locales-config", "es")
    locale.add_translations("es", messages)
    locale.set_locale("es")
    app = from_environment(
        SQLitePool(":memory:"),
        (),
        providers={"config": config, "cache": memory, "i18n": locale.get_provider()},
    )
    with TestClient(app) as client:
        assert client.get("/health/ready").status_code == 200
        assert app.state.bonds.require("config") is config
        assert app.state.bonds.require("cache") is memory
        with pytest.raises(KeyError) as missing:
            config.get_required("MISSING")
        assert missing.value.args[0] == interpolate(
            messages["config.error.required"], {"key": "MISSING"}
        )
