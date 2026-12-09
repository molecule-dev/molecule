"""Test tier changes against the original entitlement payload and SQL providers."""

import asyncio
import json
import shutil
from datetime import UTC, datetime, timedelta
from pathlib import Path
from secrets import token_urlsafe
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, Request
from molecule_api.bond import BondRegistry
from molecule_api.database import DataStore
from molecule_api.entitlements import (
    Entitlements,
    PlanCache,
    PlanState,
    Tier,
    define_tiers,
)
from molecule_api.project import from_environment
from molecule_api.server import USER


def tiers():
    return define_tiers(
        {
            "anonymous": Tier("anonymous", "anonymous", "Guest", 1),
            "free": Tier("free", "free", "Free", 3),
            "monthly": Tier("monthly", "pro", "Pro Monthly", 10),
            "yearly": Tier("yearly", "pro", "Pro Yearly", 20),
        },
        default_plan_key="free",
        category_order=("anonymous", "free", "pro"),
    )


def test_tier_registry_and_upgrade_payload():
    registry = tiers()
    assert registry.find_tier("absent") == registry.get_default_tier()
    assert registry.find_tier(None).plan_key == "free"
    assert registry.get_category_rank("anonymous") == 0
    assert registry.get_next_category("anonymous") == "free"
    assert registry.get_category_rank("unknown") is None
    assert registry.get_next_category("pro") is None
    with pytest.raises(ValueError, match="defaultPlanKey"):
        define_tiers({}, default_plan_key="free", category_order=("free",))
    with pytest.raises(ValueError, match="not in categoryOrder"):
        define_tiers(
            {"free": registry.find_tier("free")},
            default_plan_key="free",
            category_order=(),
        )

    entitlements = Entitlements[int](BondRegistry())
    assert not entitlements.has_provider()
    with pytest.raises(LookupError, match="Entitlements provider not configured"):
        entitlements.get_provider()
    provider = SimpleNamespace(
        find_tier=registry.find_tier,
        get_default_tier=registry.get_default_tier,
        get_all_tiers=registry.get_all_tiers,
        get_category_rank=registry.get_category_rank,
        get_next_category=registry.get_next_category,
    )
    entitlements.set_provider(provider)
    assert entitlements.has_provider() and entitlements.get_provider() is provider
    assert entitlements.build_limit_error(
        "items",
        "anonymous",
        1,
        upgraded_limit=lambda limit: limit,
        retry_after=0,
    ) == {
        "error": "Limit reached (1). Create a free account for more.",
        "limitType": "items",
        "currentLimit": 1,
        "upgradedLimit": 3,
        "currentTier": "anonymous",
        "upgradeTier": "free",
        "requiresSignup": True,
        "retryAfter": 0,
    }


async def test_entitlement_registry_errors_and_cache_match_original_typescript():
    node = shutil.which("node")
    original = (
        Path(__file__).resolve().parents[2] / "packages/api/core/entitlements/src"
    )
    if node is None or not original.is_dir():
        pytest.skip("Node and the original TypeScript entitlements source are required")

    expiry = "2025-12-31T16:00:02-08:00"
    rows = {
        "paid": {"planKey": "monthly", "planExpiresAt": expiry},
        "guest": {"planKey": "yearly", "isAnonymous": True},
        "staff": {"planKey": None},
    }
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
            import { readFileSync } from 'node:fs';
            import { registerHooks } from 'node:module';
            const source = process.argv[1];
            globalThis.rows = JSON.parse(readFileSync(0, 'utf8'));
            const calls = globalThis.calls = [];
            const modules = {
              '@molecule/api-i18n': `export const t = (key, values, options) =>
            Object.entries(values ?? {}).reduce(
              (text, [name, value]) => text.replaceAll('{{' + name + '}}', String(value)),
              options.defaultValue,
            );`,
          '@molecule/api-bond': `
                const providers = new Map();
                export const bond = (key, value) => providers.set(key, value);
                export const expectBond = () => {};
                export const isBonded = key => providers.has(key);
                export const require = key => {
                  if (!providers.has(key)) throw new Error('unbound');
                  return providers.get(key);
                };`,
              '@molecule/api-database': `export const findById = async (_, id) => {
                globalThis.calls.push(id);
                return globalThis.rows[id];
              };`,
            };
            registerHooks({
              resolve(specifier, context, next) {
                if (modules[specifier]) {
                  return {
                    shortCircuit: true,
                    url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]),
                  };
                }
                if (specifier.startsWith('./') && specifier.endsWith('.js')) {
                  return next(specifier.slice(0, -3) + '.ts', context);
                }
                return next(specifier, context);
              },
            });
            const { defineTiers } = await import(source + '/registry.ts');
            const { getProvider, setProvider } = await import(source + '/provider.ts');
            const { buildLimitError } = await import(source + '/error.ts');
            const cache = await import(source + '/cache.ts');
            const tiers = Object.fromEntries([
              ['anonymous', 'anonymous', 'Guest', 1], ['free', 'free', 'Free', 3],
              ['monthly', 'pro', 'Pro Monthly', 10], ['yearly', 'pro', 'Pro Yearly', 20],
            ].map(([planKey, category, name, limits]) =>
              [planKey, {planKey, category, name, limits}]));
            const options = { tiers, defaultPlanKey: 'free', categoryOrder: ['anonymous', 'free', 'pro'] };
            const failures = [];
            for (const operation of [
              () => getProvider(),
              () => defineTiers({ ...options, defaultPlanKey: 'invalid' }),
              () => defineTiers({ ...options, categoryOrder: [] }),
            ]) {
              try { operation(); } catch (error) { failures.push(error.message); }
            }
            const registry = defineTiers(options);
            setProvider(registry);
            const limits = ['anonymous', 'free', 'pro'].map(category =>
              buildLimitError({
                limitType: 'items', category, currentLimit: 3, retryAfter: 0,
                resolveUpgradedLimit: value => value,
              }));
            let now = Date.parse('2026-01-01T00:00:00Z');
            Date.now = () => now;
            cache.configurePlanCache({ maxEntries: 2, ttlMs: 5000,
              effectivePlanKeyResolver: (key, _, userId) => userId === 'staff' ? 'annual' : key });
            const plans = [
              await cache.getCachedPlanState('paid'), await cache.getCachedPlanState('paid'),
              await cache.getCachedPlanState('guest'), await cache.getCachedPlanState('staff'),
            ];
            now += 2001;
            plans.push(await cache.getCachedPlanState('paid'));
            cache.invalidateCachedPlanKey('paid');
            plans.push(await cache.getCachedPlanState('paid'));
            const sizes = [cache.planCacheSize()];
            now += 6000;
            cache.sweepExpiredPlanCacheEntries();
            sizes.push(cache.planCacheSize());
            console.log(JSON.stringify({ failures, limits, plans, calls, sizes }));
            """,
        original.as_uri(),
        env={},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(
        process.communicate(json.dumps(rows).encode()), 10
    )
    assert process.returncode == 0, diagnostic.decode()

    entitlements = Entitlements[int](BondRegistry())
    registry = tiers()
    with pytest.raises(LookupError) as missing_provider:
        entitlements.get_provider()
    with pytest.raises(ValueError) as missing_default:
        define_tiers({}, default_plan_key="invalid", category_order=())
    with pytest.raises(ValueError) as missing_category:
        define_tiers(
            {tier.plan_key: tier for tier in registry.get_all_tiers()},
            default_plan_key="free",
            category_order=(),
        )
    entitlements.set_provider(registry)

    now = datetime(2026, 1, 1, tzinfo=UTC).timestamp()
    calls = []

    async def load(user_id):
        calls.append(user_id)
        return rows.get(user_id)

    cache = PlanCache(
        load,
        clock=lambda: now,
        max_entries=2,
        ttl_ms=5000,
        effective_plan_key=lambda key, _, user_id: (
            "annual" if user_id == "staff" else key
        ),
    )
    plans = [
        await cache.get_cached_plan_state(user_id)
        for user_id in ("paid", "paid", "guest", "staff")
    ]
    now += 2.001
    plans.append(await cache.get_cached_plan_state("paid"))
    cache.invalidate("paid")
    plans.append(await cache.get_cached_plan_state("paid"))
    sizes = [cache.size()]
    now += 6
    cache.sweep()
    sizes.append(cache.size())

    assert {
        "failures": [
            str(error.value)
            for error in (missing_provider, missing_default, missing_category)
        ],
        "limits": [
            entitlements.build_limit_error(
                "items", category, 3, upgraded_limit=int, retry_after=0
            )
            for category in ("anonymous", "free", "pro")
        ],
        "plans": [
            {"planKey": state.plan_key, "planExpiresAt": state.plan_expires_at}
            for state in plans
        ],
        "calls": calls,
        "sizes": sizes,
    } == json.loads(output)


async def test_cache_expires_at_billing_boundary_and_bounds_entries():
    now = datetime(2026, 1, 1, tzinfo=UTC).timestamp()
    expiry = "2025-12-31T16:00:02-08:00"
    calls = []

    async def load(user_id):
        calls.append(user_id)
        return {
            "planKey": "monthly",
            "planExpiresAt": "invalid" if user_id == "bad" else expiry,
            "isAnonymous": user_id == "guest",
        }

    cache = PlanCache(load, max_entries=2, clock=lambda: now)
    assert await cache.get_cached_plan_state("paid") == PlanState("monthly", expiry)
    assert await cache.get_cached_plan_key("paid") == "monthly"
    assert calls == ["paid"]
    now += 2
    assert await cache.get_cached_plan_state("paid") == PlanState(None, expiry)
    cache.configure(
        ttl_ms=1000, effective_plan_key=lambda key, expiry, user_id: "staff"
    )
    assert await cache.get_cached_plan_key("paid") is None
    assert await cache.get_cached_plan_key("guest") == "anonymous"
    assert await cache.get_cached_plan_key("other") == "staff"
    assert cache.size() == 2
    assert await cache.get_cached_plan_key("paid") == "staff"
    assert calls.count("paid") == 3
    cache.configure(effective_plan_key=None)
    assert await cache.get_cached_plan_key("bad") is None
    now += 1
    cache.sweep()
    assert cache.size() == 0


async def test_invalidating_during_a_lookup_cannot_restore_an_old_entry():
    started = asyncio.Event()
    resume = asyncio.Event()
    plan_key = "monthly"

    async def load(_user_id):
        captured = plan_key
        started.set()
        await resume.wait()
        return {"planKey": captured}

    cache = PlanCache(load)
    pending = asyncio.create_task(cache.get_cached_plan_key("user"))
    await started.wait()
    plan_key = None
    cache.invalidate("user")
    resume.set()
    assert await pending == "monthly"
    assert cache.size() == 0
    assert await cache.get_cached_plan_key("user") is None
    cache.clear()
    assert cache.size() == 0


async def test_session_tiers_and_upgrade_responses_use_database(
    resource_database, monkeypatch
):
    secret = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", secret)
    monkeypatch.setenv("JWT_PUBLIC_KEY", secret)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    app = from_environment(
        resource_database, [USER], providers={"entitlements": tiers()}
    )
    entitlements = Entitlements[int](app.state.bonds)

    async def use(_user_id, request: Request):
        return int(request.query_params["count"])

    @app.get("/permitted", dependencies=[Depends(entitlements.require_category("pro"))])
    @app.get(
        "/ranked", dependencies=[Depends(entitlements.require_category_at_least("pro"))]
    )
    @app.get(
        "/limited",
        dependencies=[
            Depends(entitlements.enforce_limit("items", int, use, status=429))
        ],
    )
    async def ok():
        return {"ok": True}

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        unauthorized = await client.get("/permitted")
        assert unauthorized.status_code == 401
        assert unauthorized.json() == {"error": "Authentication required."}
        created = await client.post(
            "/api/users",
            json={"email": "tier@example.test", "password": "validpassword"},
        )
        assert created.status_code == 201
        body = created.json()
        headers = {"authorization": f"Bearer {body['accessToken']}"}
        user_id = body["user"]["id"]
        denied = await client.get("/permitted", headers=headers)
        assert denied.status_code == 403
        assert denied.json() == {
            "error": "Limit reached (0). Upgrade your plan for more.",
            "limitType": "category",
            "currentLimit": 0,
            "upgradedLimit": None,
            "currentTier": "free",
            "upgradeTier": "pro",
            "requiresSignup": False,
        }
        assert (await client.get("/ranked", headers=headers)).json()[
            "currentLimit"
        ] == 1
        assert (
            await client.get("/limited?count=2", headers=headers)
        ).status_code == 200
        limited = await client.get("/limited?count=3", headers=headers)
        assert limited.status_code == 429
        assert limited.json()["upgradedLimit"] == 10
        store = DataStore(resource_database)
        await store.update(
            "users",
            {
                "planKey": "monthly",
                "planExpiresAt": datetime.now(UTC) + timedelta(days=1),
            },
            id=user_id,
        )
        entitlements.get_plan_cache().invalidate(user_id)
        assert (await client.get("/permitted", headers=headers)).status_code == 200
        assert (await client.get("/ranked", headers=headers)).status_code == 200
        assert (
            await client.get("/limited?count=3", headers=headers)
        ).status_code == 200
