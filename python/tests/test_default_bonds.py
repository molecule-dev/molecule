"""Composed ASGI defaults, development profiles, route groups, and migrations."""

import asyncio
import os
from uuid import uuid4

import httpx
import pytest
from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import Response
from molecule_api.analytics import Analytics
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.bonds.totp import Totp
from molecule_api.database import DataStore
from molecule_api.default_bonds import (
    DefaultBonds,
    IdParam,
    NoopAnalytics,
    UuidParam,
    create_default_billing_router,
    create_migrator,
    mount_default_device_routes,
    mount_default_user_routes,
    require_ownership,
    require_user_ownership,
    track_auth_event,
    validation_error,
)
from molecule_api.entitlements import Entitlements, PlanCache, Tier, TierRegistry
from molecule_api.oauth import OAuth
from molecule_api.resources.devices import DeviceRoutes
from molecule_api.resources.password_reset import UserPasswordReset
from molecule_api.resources.payment_records import PaymentPlans
from molecule_api.resources.two_factor import UserTwoFactor
from molecule_api.resources.users import UserRoutes
from molecule_api.server import USER
from molecule_api.session import AuthOptions, Sessions
from pydantic import ValidationError


def _credential():
    material = uuid4().hex + uuid4().hex
    return JwtSessionTokens(material, material, "HS256")


async def test_default_stripe_router_matches_original_express(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Express resource fixture is required")
    tiers = [
        {"key": "free", "name": "Free", "prices": []},
        {
            "key": "team",
            "name": "Team",
            "prices": [
                {"stripePriceId": "team_m", "period": "month", "price": "$10"},
                {"stripePriceId": "team_y", "period": "year", "price": "$100"},
            ],
        },
        {"key": "unmapped", "prices": [{"stripePriceId": "unmapped"}]},
    ]
    keys = {"free": "free", "teamMonthly": "team-m", "teamYearly": "team-y"}
    cases = [
        ("GET", "tiers", None, None),
        ("GET", "status", None, None),
        ("GET", "status", "owner", None),
        ("GET", "status", "expired", None),
        ("POST", "checkout", None, {}),
        ("POST", "checkout", None, {"priceId": "team_m"}),
        ("POST", "checkout", "owner", {"priceId": ""}),
        ("POST", "checkout", "owner", {"priceId": False}),
        ("POST", "checkout", "owner", {"priceId": "missing"}),
        ("POST", "checkout", "owner", {"priceId": "team_m"}),
        ("POST", "checkout", "owner", {"priceId": "team_y"}),
        ("POST", "checkout", "owner", {"priceId": "unmapped"}),
        ("POST", "cancel", None, None),
        ("POST", "cancel", "expired", None),
        ("POST", "cancel", "owner", None),
        ("POST", "checkout", "owner", {"priceId": "late"}),
    ]
    records = {
        "owner": {"planKey": "team-m"},
        "expired": {"planKey": "team-m", "planExpiresAt": "2020-01-01T00:00:00Z"},
    }
    entitled = {
        "free": {"category": "free", "name": "Free", "limits": {"seats": 1}},
        "team-m": {"category": "team", "name": "Team", "limits": {"seats": 5}},
    }
    native = await run_original_provider(
        "infrastructure/bonds-default-express",
        """
        const {once} = await import('node:events');
        const {default:express} = await import('express');
        const {bond} = await import('@molecule/api-bond');
        const {plans} = await import('@molecule/api-resource-payment');
        bond('datastore', {findById: (_table, id) => data.records[id]});
        const findTier = key => ({
          planKey: key in data.entitled ? key : 'free', ...(data.entitled[key] ?? data.entitled.free),
        });
        bond('entitlements', {findTier});
        const calls = [];
        bond('payments','stripe',{
          updateSubscription({userId, newProductId}) {
            calls.push(['checkout', userId, newProductId]);
            if (newProductId === 'unmapped') return {};
            if (newProductId === 'team_y')
              return {updated:true,subscription:{productId:newProductId}};
            return {checkoutUrl:'https://payments.example.test/checkout'};
          },
          cancelSubscription({userId}) {
            calls.push(['cancel', userId]);
            return userId === 'owner';
          },
        });
        const app = express();
        app.use(express.json());
        app.use((req,res,next) => {
          res.locals.session = {userId:req.get('X-Billing-Fixture')};
          next();
        });
        app.use(provider.createBillingRouter({getPricingTiers:()=>data.tiers,planKeys:data.keys}));
        const server = app.listen(0,'127.0.0.1');
        await once(server,'listening');
        const result = [];
        try {
          for (const [method,endpoint,user,body] of data.cases) {
            if (body?.priceId === 'late') data.tiers[1].prices[0].stripePriceId = 'late';
            const response = await fetch(`http://127.0.0.1:${server.address().port}/${endpoint}`, {
              method, headers:{'Content-Type':'application/json',...(user?{'X-Billing-Fixture':user}:{})},
              body:body===null ? undefined : JSON.stringify(body),
            });
            result.push([response.status,await response.json()]);
          }
        } finally { await new Promise(resolve => server.close(resolve)); }
        console.log(JSON.stringify({result,calls,plans:[plans['team-m'],plans['team-y']]}));
        """,
        {
            "tiers": tiers,
            "keys": keys,
            "cases": cases,
            "records": records,
            "entitled": entitled,
        },
        fixtures=(fixture,),
        entry="billing",
    )

    calls = []

    class Stripe:
        provider_name = "stripe"

        async def update_subscription(self, user_id, product):
            calls.append(["checkout", user_id, product])
            if product == "unmapped":
                return {}
            if product == "team_y":
                return {"updated": True, "subscription": {"productId": product}}
            return {"checkoutUrl": "https://payments.example.test/checkout"}

        async def cancel_subscription(self, user_id):
            calls.append(["cancel", user_id])
            return user_id == "owner"

    async def load(user_id):
        return records.get(user_id)

    bonds = BondRegistry()
    plans = PaymentPlans()
    bonds.bond("plans", plans)
    bonds.bond("payments", "stripe", Stripe())
    entitlements = Entitlements(bonds)
    entitlements.set_provider(
        TierRegistry(
            {key: Tier(key, **tier) for key, tier in entitled.items()},
            "free",
            ["free", "team"],
        )
    )
    entitlements.set_plan_cache(PlanCache(load))
    app = FastAPI()
    app.include_router(
        create_default_billing_router(
            bonds,
            get_pricing_tiers=lambda: tiers,
            plan_keys=keys,
            resolve_user_id=lambda request: request.headers.get("X-Billing-Fixture"),
        )
    )
    result = []
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"
    ) as client:
        for method, endpoint, user, body in cases:
            if body and body.get("priceId") == "late":
                tiers[1]["prices"][0]["stripePriceId"] = "late"
            response = await client.request(
                method,
                f"/{endpoint}",
                headers={"X-Billing-Fixture": user} if user else {},
                json=body,
            )
            result.append([response.status_code, response.json()])
    assert {
        "result": result,
        "calls": calls,
        "plans": [plans.find_plan("team-m"), plans.find_plan("team-y")],
    } == native


async def test_default_param_schemas_and_handlers_match_original(run_original_provider):
    fixture = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Express resource fixture is required")
    values = [
        {"id": "arbitrary"},
        {"id": ""},
        {"id": 9},
        {},
        {"id": "191E1774-97B3-7579-9DEB-0D99D064955F"},
        {"id": "00000000-0000-0000-0000-000000000000"},
        {"id": "ffffffff-ffff-ffff-ffff-ffffffffffff"},
        {"id": "a8b8eba9-2da2-0bb4-8452-2b5ca7b835a8"},
    ]
    rows = {
        "number": {"id": "number", "owner_id": 123, "user_id": "123"},
        "owner": {"id": "owner", "owner_id": "owner", "user_id": "reader"},
        "absent": {"id": "absent"},
    }
    cases = [
        ("number", "123"),
        ("owner", "owner"),
        ("owner", "reader"),
        ("missing", "owner"),
        ("absent", "owner"),
    ]
    issues = [{"field": "id", "code": "invalid_type"}]
    native = await run_original_provider(
        "infrastructure/bonds-default-express",
        """
        const {bond} = await import('@molecule/api-bond');
        const schemas = await loadApiProvider(name, fixtures, 'schemas');
        bond('datastore', {findById: (_table, id) => data.rows[id]});
        const ownership = [];
        for (const [id,user] of data.cases) {
          ownership.push([await provider.requireOwnership('fixture',id,user),
            await provider.requireUserOwnership('fixture',id,user)]);
        }
        const validation = {};
        provider.validationError({
          status(code){validation.code=code; return this;},
          json(body){validation.body=body; return this;},
        }, data.issues);
        console.log(JSON.stringify({ownership,validation,
          schemas:data.values.map(value=>[schemas.idParamSchema.safeParse(value).success,
            schemas.uuidParamSchema.safeParse(value).success])}));
        """,
        {"values": values, "rows": rows, "cases": cases, "issues": issues},
        fixtures=(fixture,),
        entry="handlers",
    )

    class Store:
        async def find_by_id(self, table, identifier):
            assert table == "fixture"
            return rows.get(identifier)

    def accepts(schema, value):
        try:
            schema.model_validate(value)
        except ValidationError:
            return False
        return True

    store = Store()
    validation = validation_error(issues)
    assert {
        "ownership": [
            [
                await require_ownership(store, "fixture", id_, user),
                await require_user_ownership(store, "fixture", id_, user),
            ]
            for id_, user in cases
        ],
        "validation": {"code": validation.status_code, "body": validation.body},
        "schemas": [
            [accepts(IdParam, value), accepts(UuidParam, value)] for value in values
        ],
    } == native


async def test_default_route_groups_mount_the_same_methods(run_original_provider):
    native = await run_original_provider(
        "resources/user",
        r"""
        const devices = await loadApiProvider('resources/device', fixtures, 'mount');
        const handlers = new Proxy({}, {get:()=>()=>null});
        const operations = [];
        const router = new Proxy({}, {get:(_target, method) => path =>
          operations.push([method.toUpperCase(), path.replace(/:([a-zA-Z]+)/g, '{$1}')])
        });
        provider.mountDefaultUserAuthRoutes(router, handlers);
        provider.mountDefaultUserOAuthLoginRoute(router, handlers);
        provider.mountDefaultUserResetPasswordRoute(router, handlers);
        provider.mountDefaultUserCrudRoutes(router, handlers);
        provider.mountDefaultUserSecurityRoutes(router, handlers);
        provider.mountDefaultUserBillingRoutes(router, handlers);
        provider.mountDefaultUserVerifyPaymentRoutes(router, handlers);
        devices.mountDefaultDeviceRoutes(router, handlers);
        console.log(JSON.stringify(operations));
        """,
        {},
        entry="mount",
    )
    bonds = BondRegistry()
    router = APIRouter()
    store = DataStore(SQLitePool(":memory:"))
    sessions, passwords = (
        Sessions(store, _credential(), AuthOptions()),
        BcryptPassword(4),
    )
    user = UserRoutes(
        store,
        sessions,
        passwords,
        UserTwoFactor(store, Totp()),
        UserPasswordReset(store, passwords, None),
        oauth=OAuth(bonds),
        payment_bonds=bonds,
    )
    mount_default_user_routes(
        router,
        user,
        "auth",
        "oauth",
        "reset-password",
        "crud",
        "security",
        "billing",
        "verify-payment",
    )
    mount_default_device_routes(router, DeviceRoutes(store, sessions), bonds=bonds)

    def operations(current):
        for route in current.routes:
            if included := getattr(route, "original_router", None):
                yield from operations(included)
            else:
                yield from ([method, route.path] for method in route.methods)

    assert list(operations(router)) == native


def test_default_bonds_select_dev_fallbacks_and_production_provider_types(monkeypatch):
    pytest.importorskip("boto3")
    pytest.importorskip("redis")
    pytest.importorskip("bullmq")
    pytest.importorskip("http_ece")
    for key in (
        "MAILGUN_API_KEY",
        "MAILGUN_DOMAIN",
        "MEILISEARCH_URL",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_S3_BUCKET",
        "VAPID_PUBLIC_KEY",
        "VAPID_PRIVATE_KEY",
        "MAPBOX_ACCESS_TOKEN",
        "GOOGLE_MAPS_API_KEY",
        "REDIS_URL",
        "REDIS_HOST",
        "REDIS_PORT",
        "OPENAI_TEXT_MODEL",
    ):
        monkeypatch.delenv(key, raising=False)
    requests = {
        "emails-mailgun": ("email", "EmailCapture", "MailgunEmail"),
        "search-meilisearch": ("search", "PostgreSQLSearch", "Meilisearch"),
        "uploads-s3": ("uploads", "FilesystemUploads", "S3Uploads"),
        "push-notifications-web-push": ("push-notifications", "PushCapture", "WebPush"),
        "geolocation-mapbox": ("geolocation", "Nominatim", "MapboxGeolocation"),
        "cache-redis": ("cache", "MemoryCache", "RedisCache"),
        "queue-redis": ("queue", "MemoryQueues", "RedisQueues"),
    }
    for environment, index in (("test", 1), ("production", 2)):
        monkeypatch.setenv("NODE_ENV", environment)
        assembly = DefaultBonds(SQLitePool(":memory:"))
        for name in requests:
            assembly.setup(name)
        assembly.setup("ai-openai").setup("ai-anthropic")
        app = assembly.app()
        bonds = app.state.bonds
        for expected in requests.values():
            assert type(bonds.get(expected[0])).__name__ == expected[index]
        named = bonds.get_all("ai")
        assert set(named) == {"openai", "anthropic"}
        assert bonds.get("ai") is named["openai"]
        assert named["openai"]._model == (
            "gpt-4o-mini" if environment == "test" else "gpt-6-luna"
        )
    monkeypatch.setenv("OPENAI_TEXT_MODEL", "test-model")
    custom = DefaultBonds(SQLitePool(":memory:")).setup("ai-openai").app()
    assert custom.state.bonds.get("ai")._model == "test-model"
    monkeypatch.setenv("NODE_ENV", "test")
    monkeypatch.setenv("REDIS_HOST", "127.0.0.1")
    configured = DefaultBonds(SQLitePool(":memory:")).setup("cache-redis").app()
    assert type(configured.state.bonds.require("cache")).__name__ == "RedisCache"


async def test_default_bonds_use_selected_auth_and_mount_order(
    resource_database, monkeypatch
):
    monkeypatch.delenv("JWT_PRIVATE_KEY", raising=False)
    monkeypatch.delenv("JWT_PUBLIC_KEY", raising=False)
    app = (
        DefaultBonds(resource_database)
        .setup("@molecule/api-resource-device")
        .setup("resource-payment")
        .setup("secrets-env")
        .setup("analytics-default")
        .app([USER], providers={"jwt": _credential(), "password": BcryptPassword(4)})
    )
    async with app.router.lifespan_context(app):
        bonds = app.state.bonds
        assert bonds.is_bonded("plans") and bonds.is_bonded("paymentRecords")
        assert isinstance(Analytics(bonds).get_provider(), NoopAnalytics)
        signup_password = f"Aa1!{uuid4().hex}"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"
        ) as client:
            signup = await client.post(
                "/api/users",
                json={
                    "email": "default@example.test",
                    "name": "Default Profile",
                    "password": signup_password,
                },
            )
            assert signup.status_code == 201
            token = signup.json()["accessToken"]
            client.cookies.clear()
            headers = {"Authorization": f"Bearer {token}"}
            assert (
                await client.get("/api/users/me", headers=headers)
            ).status_code == 200
            assert (
                await client.get("/api/devices", headers=headers)
            ).status_code == 200
            assert (await client.get("/api/devices")).status_code == 401
            assert (
                await client.post("/api/users/logout", headers=headers)
            ).status_code == 200
            assert (
                await client.get("/api/users/me", headers=headers)
            ).status_code == 401
        sessions = Sessions(DataStore(resource_database), _credential(), AuthOptions())
        user = UserRoutes(DataStore(resource_database), sessions, BcryptPassword(4))
        router = APIRouter()
        mount_default_user_routes(router, user, "crud", "oauth", "security")
        mount_default_device_routes(
            router, DeviceRoutes(DataStore(resource_database), sessions)
        )
        mounted = FastAPI()
        mounted.include_router(router)
        paths = list(mounted.openapi()["paths"])
        assert paths.index("/users/me") < paths.index("/users/{id}")
        assert "/users/log-in/oauth" not in paths and "/users/log-in" not in paths
        assert "/users/{id}/password" in paths and "/devices/{id}" in paths


async def test_default_migration_order_and_ownership_are_bound_to_selected_database(
    resource_database, tmp_path
):
    primary, extra = tmp_path / "primary", tmp_path / "extra"
    primary.mkdir()
    extra.mkdir()
    (primary / "01.sql").write_text(
        "CREATE TABLE fixture (id TEXT PRIMARY KEY, owner_id TEXT, user_id TEXT)"
    )
    (primary / "02.sql").write_text("CREATE TABLE fixture (id TEXT PRIMARY KEY)")
    (extra / "01.sql").write_text(
        "INSERT INTO fixture VALUES ('found', 'owner', 'user')"
    )
    (extra / "README.txt").write_text("ignored")
    try:
        await create_migrator(resource_database, primary, tmp_path / "absent", extra)()
        store = DataStore(resource_database)
        assert await require_ownership(store, "fixture", "missing", "owner") == {
            "ok": False,
            "status": 404,
        }
        assert await require_ownership(store, "fixture", "found", "other") == {
            "ok": False,
            "status": 404,
        }
        assert (await require_ownership(store, "fixture", "found", "owner"))["ok"]
        assert (await require_user_ownership(store, "fixture", "found", "user"))["ok"]
        assert await require_user_ownership(store, "fixture", "found", "owner") == {
            "ok": False,
            "status": 404,
        }
    finally:
        await resource_database.close()


async def test_default_migrator_records_completed_files_and_retries_rolled_back_files(
    resource_database, tmp_path
):
    primary, extra = tmp_path / "primary", tmp_path / "extra"
    primary.mkdir()
    extra.mkdir()
    (primary / "01.sql").write_text(
        "CREATE TABLE migration_fixture (id TEXT PRIMARY KEY)"
    )
    (extra / "01.sql").write_text("INSERT INTO migration_fixture VALUES ('once')")
    migrate = create_migrator(resource_database, primary, extra)
    try:
        await asyncio.gather(migrate(), migrate())
        await migrate()
        entries = await resource_database.query(
            'SELECT "file" FROM "_molecule_migrations" ORDER BY "file"'
        )
        assert [entry["file"] for entry in entries.rows] == ["01.sql", "extra/01.sql"]
        assert (
            await resource_database.query("SELECT id FROM migration_fixture")
        ).rows == [{"id": "once"}]
        broken = extra / "02.sql"
        broken.write_text(
            "INSERT INTO migration_fixture VALUES ('recovered'); "
            "INSERT INTO missing_migration_fixture VALUES ('invalid');"
        )
        with pytest.raises(Exception, match="missing_migration_fixture"):
            await migrate()
        assert (
            await resource_database.query("SELECT id FROM migration_fixture")
        ).rows == [{"id": "once"}]
        broken.write_text("INSERT INTO migration_fixture VALUES ('recovered')")
        await migrate()
        await migrate()
        result = await resource_database.query(
            "SELECT id FROM migration_fixture ORDER BY id"
        )
        assert result.rows == [{"id": "once"}, {"id": "recovered"}]
    finally:
        await resource_database.close()


async def test_named_migration_wrappers_commit_only_with_their_ledger(
    resource_database, tmp_path
):
    (tmp_path / "01.sql").write_text(
        "-- The application controls the outer commit.\n"
        "BEGIN TRANSACTION; CREATE TABLE wrapped_migration (value TEXT); "
        "INSERT INTO wrapped_migration VALUES ('first; COMMIT'); COMMIT;"
    )
    migrate = create_migrator(resource_database, tmp_path)
    second = tmp_path / "02.sql"
    try:
        await migrate()
        second.write_text(
            "BEGIN; INSERT INTO wrapped_migration VALUES ('partial'); "
            "INSERT INTO nonexistent_wrapped_migration VALUES ('never'); COMMIT;"
        )
        with pytest.raises(Exception, match="nonexistent_wrapped_migration"):
            await migrate()
        assert (
            await resource_database.query("SELECT value FROM wrapped_migration")
        ).rows == [{"value": "first; COMMIT"}]
        second.write_text(
            "BEGIN; INSERT INTO wrapped_migration VALUES ('premature'); COMMIT; "
            "INSERT INTO wrapped_migration VALUES ('untracked');"
        )
        with pytest.raises(ValueError, match="after its last SQL statement"):
            await migrate()
        second.write_text(
            "BEGIN; INSERT INTO wrapped_migration VALUES ('recovered'); COMMIT;"
        )
        await migrate()
        await migrate()
        assert (
            await resource_database.query(
                'SELECT "file" FROM "_molecule_migrations" ORDER BY "file"'
            )
        ).rows == [{"file": "01.sql"}, {"file": "02.sql"}]
        assert (
            await resource_database.query(
                "SELECT value FROM wrapped_migration ORDER BY value"
            )
        ).rows == [{"value": "first; COMMIT"}, {"value": "recovered"}]
    finally:
        await resource_database.close()


async def test_named_migration_adopts_legacy_ledger_without_replaying_sql(
    resource_database, tmp_path
):
    primary, other = tmp_path / "primary", tmp_path / "other"
    primary.mkdir()
    other.mkdir()
    (primary / "01.sql").write_text(
        "INSERT INTO legacy_rows VALUES ('must not replay');"
    )
    (other / "01.sql").write_text("CREATE TABLE unrelated_rows (value TEXT);")
    (primary / "02.sql").write_text("INSERT INTO legacy_rows VALUES ('new row');")
    await resource_database.open()
    stamp_type = "TEXT" if resource_database.provider == "sqlite" else "TIMESTAMPTZ"
    try:
        await resource_database.query("CREATE TABLE legacy_rows (value TEXT)")
        await resource_database.query("INSERT INTO legacy_rows VALUES ('persisted')")
        await resource_database.query(
            f'CREATE TABLE "_molecule_migrations" ("file" TEXT PRIMARY KEY, "applied_at" {stamp_type} NOT NULL)'
        )
        await resource_database.query(
            "INSERT INTO \"_molecule_migrations\" VALUES ('01.sql', '2026-01-01T00:00:00Z')"
        )
        first = (
            await resource_database.query(
                'SELECT "applied_at" FROM "_molecule_migrations"'
            )
        ).rows[0]
        for evidence in (None, (other,)):
            with pytest.raises(ValueError, match="Ambiguous legacy migration"):
                await create_migrator(
                    resource_database,
                    primary,
                    namespace="fixture",
                    legacy_directories=evidence,
                )()
        migration = create_migrator(
            resource_database, primary, namespace="fixture", legacy_directories=()
        )
        await migration()
        await migration()
        ledger = (
            await resource_database.query(
                'SELECT "file", "namespace", "applied_at" FROM "_molecule_migrations" ORDER BY "file"'
            )
        ).rows
        assert [(row["file"], row["namespace"]) for row in ledger] == [
            ("fixture/01.sql", "fixture"),
            ("fixture/02.sql", "fixture"),
        ]
        assert ledger[0]["applied_at"] == first["applied_at"]
        assert (
            await resource_database.query(
                "SELECT value FROM legacy_rows ORDER BY value"
            )
        ).rows == [{"value": "new row"}, {"value": "persisted"}]
    finally:
        await resource_database.close()


async def test_named_migration_adopts_existing_schema_only_when_creating_history(
    resource_database, tmp_path
):
    (tmp_path / "01.sql").write_text(
        "CREATE TABLE preledger_rows (value TEXT); INSERT INTO preledger_rows VALUES ('already present');"
    )
    await resource_database.open()
    try:
        await resource_database.query("CREATE TABLE preledger_rows (value TEXT)")
        await resource_database.query(
            "INSERT INTO preledger_rows VALUES ('already present')"
        )
        migrate = create_migrator(resource_database, tmp_path)
        await migrate()
        await migrate()
        assert (
            await resource_database.query('SELECT "file" FROM "_molecule_migrations"')
        ).rows == [{"file": "01.sql"}]
        assert (
            await resource_database.query("SELECT value FROM preledger_rows")
        ).rows == [{"value": "already present"}]
    finally:
        await resource_database.close()


async def test_default_auth_tracking_records_success_only():
    class Recorder(NoopAnalytics):
        def __init__(self):
            self.events = []

        async def track(self, event):
            self.events.append(event)

    provider = Recorder()
    registry = BondRegistry()
    Analytics(registry).set_provider(provider)
    app = FastAPI()

    async def finish(request: Request):
        code = 403 if request.path_params["id"] == "deny" else 204
        return Response(status_code=code)

    app.add_api_route(
        "/auth/{id}", track_auth_event("user.authentication", finish, registry)
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://fixture.test"
    ) as client:
        assert (await client.get("/auth/allow")).status_code == 204
        assert (await client.get("/auth/deny")).status_code == 403
    assert provider.events == [
        {
            "name": "user.authentication",
            "properties": {"method": "GET", "userId": "allow"},
        }
    ]
