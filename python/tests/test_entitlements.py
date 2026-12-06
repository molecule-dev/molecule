"""Test tier changes against the original entitlement payload and SQL providers."""

import asyncio
from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe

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
    with pytest.raises(ValueError, match="Default plan key"):
        define_tiers({}, default_plan_key="free", category_order=("free",))
    with pytest.raises(ValueError, match="undeclared category"):
        define_tiers(
            {"free": registry.find_tier("free")},
            default_plan_key="free",
            category_order=(),
        )

    entitlements = Entitlements[int](BondRegistry())
    assert not entitlements.has_provider()
    entitlements.set_provider(registry)
    assert entitlements.has_provider()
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


async def test_cache_expires_at_billing_boundary_and_bounds_entries():
    now = datetime(2026, 1, 1, tzinfo=UTC).timestamp()
    expiry = "2026-01-01T00:00:02.000Z"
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
