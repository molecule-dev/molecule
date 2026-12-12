"""Verify provider budgets, refunds, and shared Redis admission under concurrency."""

import asyncio
import json
import os
import subprocess
from pathlib import Path
from shutil import which
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.rate_limit import (
    RateLimitOptions,
    RateLimitProvider,
    RateLimits,
    create_rate_limit_middleware,
)
from starlette.responses import Response


async def test_fixed_window_expiry_refund_and_bounded_admission():
    now = [1000.0]
    provider = MemoryRateLimit(
        RateLimitOptions(1000, 3), capacity=1, clock=lambda: now[0]
    )
    assert isinstance(provider, RateLimitProvider)
    assert (await provider.consume("first", 2)).remaining == 1
    assert not (await provider.consume("first", 2)).allowed
    assert (await provider.check("first")).remaining == 1
    assert (await provider.consume("second")).retry_after == 1
    await provider.refund("first", 2)
    assert (await provider.check("first")).remaining == 3
    assert (await provider.consume("second", window_ms=1000, maximum=1)).allowed
    assert not (await provider.consume("second", maximum=1)).allowed
    assert await provider.get_remaining("second") == 0
    now[0] += 1
    assert (await provider.consume("fresh")).allowed
    with pytest.raises(ValueError):
        await provider.consume("fresh", 0)
    with pytest.raises(ValueError):
        await provider.consume("fresh", window_ms=0)


async def test_rate_limit_core_resolves_current_provider_and_validates_budget():
    bonds = BondRegistry()
    limits = RateLimits(bonds)
    assert not limits.has_provider()
    with pytest.raises(LookupError, match="Rate-limit provider not configured"):
        await limits.check("fixture")
    first = MemoryRateLimit(RateLimitOptions(1000, 2), clock=lambda: 1000.1)
    limits.set_provider(first)
    assert limits.has_provider() and limits.get_provider() is first
    assert (await limits.consume("fixture", maximum=3)).remaining == 2
    assert await limits.get_remaining("fixture") == 2
    await limits.refund("fixture")
    assert (await limits.check("fixture")).remaining == 2
    limits.configure(RateLimitOptions(2**53 - 1, 2))
    assert (await limits.check("fixture")).reset_epoch_seconds == (
        2**53 - 1 + 1000100 + 999
    ) // 1000
    await limits.consume("fixture")
    await limits.reset("fixture")
    assert await limits.get_remaining("fixture") == 2
    second = MemoryRateLimit(RateLimitOptions(1000, 3))
    bonds.bond("rate-limit", second)
    assert (
        limits.get_provider() is second and await limits.get_remaining("fixture") == 3
    )


@pytest.mark.parametrize(
    "skip_failure, skip_success, skipped_status",
    [(True, False, 400), (False, True, 204)],
)
def test_http_middleware_refunds_only_the_configured_completed_status(
    skip_failure, skip_success, skipped_status
):
    bonds = BondRegistry()
    provider = MemoryRateLimit(clock=lambda: 1000.1)
    bonds.bond("rate-limit", provider)
    app = FastAPI()
    app.add_middleware(
        create_rate_limit_middleware(
            bonds,
            RateLimitOptions(
                1000,
                1,
                skip_failed_requests=skip_failure,
                skip_successful_requests=skip_success,
            ),
        )
    )

    @app.get("/status/{status}")
    def respond(status: int):
        return Response(status_code=status)

    with TestClient(app, client=("127.0.0.1", 9000)) as client:
        for _ in range(2):
            skipped = client.get(f"/status/{skipped_status}")
            assert skipped.status_code == skipped_status
            assert skipped.headers["RateLimit-Limit"] == "1"
            assert skipped.headers["RateLimit-Remaining"] == "0"
            assert skipped.headers["RateLimit-Reset"] == "1002"
        counted_status = 204 if skip_failure else 400
        assert client.get(f"/status/{counted_status}").status_code == counted_status
        denied = client.get(f"/status/{skipped_status}")
        assert denied.status_code == 429
        assert denied.headers["Retry-After"] == "1"
        assert denied.json() == {"error": "Too many requests. Please try again later."}
    with TestClient(app, client=("127.0.0.2", 9000)) as client:
        assert client.get(f"/status/{counted_status}").status_code == counted_status


async def test_memory_rate_limit_matches_typescript_windows_and_overrides():
    node = which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/bonds/rate-limit/memory/src/provider.ts"
    )
    if not node or not source.is_file():
        pytest.skip("Node and the original Molecule provider source are required")
    oracle = """
const { provider } = await import(process.argv[1]);
let now = 1000100;
Date.now = () => now;
provider.configure({windowMs: 1000, max: 3, keyPrefix: 'parity'});
const output = [];
const record = async result => {
  const state = await result;
  output.push([state.allowed, state.remaining, state.total, state.resetAt.getTime(), state.retryAfter ?? null]);
};
await record(provider.check('fixture'));
await record(provider.consume('fixture', 2, {windowMs: 1500, max: 2}));
await record(provider.consume('fixture', 2));
await provider.refund('fixture');
await record(provider.check('fixture'));
now += 900;
provider.configure({windowMs: 500, max: 2, keyPrefix: 'parity'});
await record(provider.check('fixture'));
await record(provider.consume('fixture', 2));
await provider.reset('fixture');
await record(provider.consume('fixture', 2));
console.log(JSON.stringify(output));
"""
    result = await asyncio.to_thread(
        subprocess.run,
        [node, "--input-type=module", "-e", oracle, source.as_uri()],
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    now = [1000.100]
    provider = MemoryRateLimit(
        RateLimitOptions(1000, 3, "parity"), clock=lambda: now[0]
    )
    observations = [
        await provider.check("fixture"),
        await provider.consume("fixture", 2, window_ms=1500, maximum=2),
        await provider.consume("fixture", 2),
    ]
    await provider.refund("fixture")
    observations.append(await provider.check("fixture"))
    now[0] += 0.9
    provider.configure(RateLimitOptions(500, 2, "parity"))
    observations.append(await provider.check("fixture"))
    observations.append(await provider.consume("fixture", 2))
    await provider.reset("fixture")
    observations.append(await provider.consume("fixture", 2))
    assert [
        [
            state.allowed,
            state.remaining,
            state.total,
            round(state.reset_at.timestamp() * 1000),
            state.retry_after,
        ]
        for state in observations
    ] == json.loads(result.stdout)


async def test_memory_rate_limit_honors_per_bucket_window_and_max_after_global_window():
    now = [1000.0]
    provider = MemoryRateLimit(
        RateLimitOptions(60_000, 100), clock=lambda: now[0]
    )
    first = await provider.consume("long-window", 1, window_ms=900_000, maximum=5)
    assert first.remaining == 4 and first.total == 5
    now[0] += 61.0
    checked = await provider.check("long-window")
    assert checked.allowed and checked.total == 5 and checked.remaining == 4
    assert await provider.get_remaining("long-window") == 4
    await provider.refund("long-window")
    after_refund = await provider.consume(
        "long-window", 1, window_ms=900_000, maximum=5
    )
    assert after_refund.remaining == 4 and after_refund.total == 5


async def test_redis_rate_limit_admits_only_the_shared_budget():
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip(
            "MOLECULE_TEST_REDIS_URL is required for live rate-limit conformance"
        )
    from molecule_api.bonds.redis_rate_limit import RedisRateLimit

    first, second = RedisRateLimit.from_url(url), RedisRateLimit.from_url(url)
    scope = f"rate-limit-parity:{uuid4().hex}:"
    options = RateLimitOptions(60000, 7, scope)
    for limiter in (first, second):
        limiter.configure(options)
    try:
        results = await asyncio.gather(
            *(client.consume("token") for client in (first, second) * 20)
        )
        assert sum(result.allowed for result in results) == 7
        assert (await second.check("token")).remaining == 0
        await first.refund("token", 2)
        assert await second.get_remaining("token") == 2
        await second.refund("token", 0)
        assert await first.get_remaining("token") == 2
        assert (await first.consume("token", maximum=9)).remaining == 3
        assert await second.get_remaining("token") == 1
    finally:
        await first.reset("token")
        await first.close()
        await second.close()


async def test_redis_rate_limiter_reports_an_outage_without_revealing_keys():
    from molecule_api.bonds.redis_rate_limit import RedisRateLimit
    from redis.asyncio import Redis

    client = Redis.from_url("redis://127.0.0.1:1", socket_connect_timeout=0.1)
    default = RedisRateLimit(client)
    available = RedisRateLimit(client, fail_open=True)
    try:
        assert not (await default.consume("key", maximum=2)).allowed
        admitted = await available.consume("key", maximum=2)
        assert admitted.allowed and admitted.remaining == 2
        over_budget = await available.consume("key", 3, maximum=2)
        assert not over_budget.allowed and over_budget.remaining == 2
    finally:
        await default.close()


async def test_redis_environment_and_connections_share_namespaced_budget(monkeypatch):
    url = os.getenv("MOLECULE_TEST_REDIS_URL")
    if not url:
        pytest.skip(
            "MOLECULE_TEST_REDIS_URL is required for Redis environment conformance"
        )
    from molecule_api.bonds.redis_rate_limit import RedisRateLimit

    address = urlsplit(url)
    db = int(address.path.lstrip("/") or "0")
    prefix = f"python-rate-limit-test:{uuid4().hex}:"
    monkeypatch.setenv("REDIS_URL", url)
    first = RedisRateLimit.from_environment(port=1, key_prefix=prefix)
    monkeypatch.delenv("REDIS_URL")
    monkeypatch.setenv("REDIS_HOST", address.hostname or "127.0.0.1")
    monkeypatch.setenv("REDIS_PORT", str(address.port or 6379))
    second = RedisRateLimit.from_environment(
        db=db, password=address.password, key_prefix=prefix
    )
    options = RateLimitOptions(1000, 2, "workspace")
    for limiter in (first, second):
        limiter.configure(options)
    try:
        accepted = await first.consume("actor", 2)
        assert accepted.allowed and accepted.remaining == 0
        assert not (await second.check("actor")).allowed
        await second.refund("actor")
        assert await first.get_remaining("actor") == 1
    finally:
        await first.reset("actor")
        await first.close()
        await second.close()
